import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../../server/src/lib/db.js';
import { MAX_MODELS, Store, normaliseEmail } from '../../server/src/lib/store.js';
import { generateDataKey } from '../../server/src/lib/crypto.js';
import { LanguageModelError } from '../../server/src/lib/slm.js';

const tempDirs: string[] = [];

function makeStore(): Store {
  return new Store(openDatabase(':memory:'), generateDataKey());
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

describe('database', () => {
  it('creates the schema on disk with restrictive permissions', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baby-model-'));
    tempDirs.push(dir);
    const file = path.join(dir, 'nested', 'app.db');
    const db = openDatabase(file);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(db.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 0 });
    db.close();
  });
});

describe('store', () => {
  it('normalises emails', () => {
    expect(normaliseEmail('  User@Example.COM ')).toBe('user@example.com');
  });

  it('registers users and authenticates them', () => {
    const store = makeStore();
    const user = store.createUser('User@Example.com', 'a-very-long-password');
    expect(user.email).toBe('user@example.com');
    expect(user.password_hash).not.toContain('a-very-long-password');
    expect(store.authenticate('user@example.com', 'a-very-long-password')?.id).toBe(user.id);
    expect(store.authenticate('user@example.com', 'wrong-password-here')).toBeUndefined();
    expect(store.authenticate('nobody@example.com', 'a-very-long-password')).toBeUndefined();
    expect(store.getUserById(9999)).toBeUndefined();
  });

  it('stores documents encrypted and only returns them to their owner', () => {
    const db = openDatabase(':memory:');
    const store = new Store(db, generateDataKey());
    const owner = store.createUser('owner@example.com', 'a-very-long-password');
    const other = store.createUser('other@example.com', 'another-long-password');
    const doc = store.addDocument(owner, 'Blood panel', 'health', 'HDL cholesterol was 62 mg/dL.');

    const raw = db.prepare('SELECT content_encrypted FROM documents WHERE id = ?').get(doc.id) as {
      content_encrypted: string;
    };
    expect(raw.content_encrypted).not.toContain('cholesterol');

    expect(store.getDocumentContent(owner, doc.id)).toEqual({
      ...doc,
      content: 'HDL cholesterol was 62 mg/dL.',
    });
    expect(store.getDocumentContent(other, doc.id)).toBeUndefined();
    expect(store.listDocuments(owner.id)).toHaveLength(1);
    expect(store.listDocuments(other.id)).toHaveLength(0);
    expect(store.chunksForUser(other)).toHaveLength(0);
    expect(store.chunksForUser(owner)[0].documentTitle).toBe('Blood panel');
  });

  it('deletes documents only for their owner', () => {
    const store = makeStore();
    const owner = store.createUser('owner@example.com', 'a-very-long-password');
    const other = store.createUser('other@example.com', 'another-long-password');
    const doc = store.addDocument(owner, 'Payslip', 'finance', 'Net pay 4200 EUR per month.');
    expect(store.deleteDocument(other, doc.id)).toBeUndefined();
    expect(store.deleteDocument(owner, doc.id)).toEqual({ clearedModels: 0 });
    expect(store.deleteDocument(owner, doc.id)).toBeUndefined();
    expect(store.chunksForUser(owner)).toHaveLength(0);
  });

  it('manages sessions, expiry and revocation', () => {
    const store = makeStore();
    const user = store.createUser('user@example.com', 'a-very-long-password');
    const session = store.createSession(user.id, 60_000);
    expect(store.getSession(session.token)?.userId).toBe(user.id);
    expect(store.getSession('unknown-token')).toBeUndefined();

    store.deleteSession(session.token);
    expect(store.getSession(session.token)).toBeUndefined();

    const expired = store.createSession(user.id, -1);
    expect(store.getSession(expired.token)).toBeUndefined();

    const revoked = store.createSession(user.id, 60_000);
    store.deleteSessionsForUser(user.id);
    expect(store.getSession(revoked.token)).toBeUndefined();
  });

  it('counts and signs out the other sessions of a user', () => {
    const store = makeStore();
    const user = store.createUser('user@example.com', 'a-very-long-password');
    const other = store.createUser('other@example.com', 'another-long-password');
    const current = store.createSession(user.id, 60_000);
    const laptop = store.createSession(user.id, 60_000);
    store.createSession(user.id, 60_000);
    store.createSession(user.id, -1);
    const elsewhere = store.createSession(other.id, 60_000);

    expect(store.countOtherSessions(user.id, current.token)).toBe(2);
    expect(store.deleteOtherSessions(user.id, current.token)).toBe(2);
    expect(store.countOtherSessions(user.id, current.token)).toBe(0);
    expect(store.getSession(current.token)?.userId).toBe(user.id);
    expect(store.getSession(laptop.token)).toBeUndefined();
    expect(store.getSession(elsewhere.token)?.userId).toBe(other.id);
  });

  it('changes a password, signs out every session and keeps documents readable', () => {
    const store = makeStore();
    const user = store.createUser('user@example.com', 'a-very-long-password');
    const current = store.createSession(user.id, 60_000);
    const phone = store.createSession(user.id, 60_000);
    store.addDocument(user, 'Notes', 'other', 'Still readable after the change.');

    expect(store.changePassword(user.id, 'a-brand-new-password', current.token)).toBe(1);
    expect(store.authenticate('user@example.com', 'a-very-long-password')).toBeUndefined();
    const reloaded = store.authenticate('user@example.com', 'a-brand-new-password');
    expect(reloaded?.id).toBe(user.id);
    expect(store.getSession(current.token)).toBeUndefined();
    expect(store.getSession(phone.token)).toBeUndefined();
    expect(store.chunksForUser(reloaded as typeof user)[0].text).toBe('Still readable after the change.');
  });

  it('exports and erases all account data', () => {
    const db = openDatabase(':memory:');
    const store = new Store(db, generateDataKey());
    const user = store.createUser('user@example.com', 'a-very-long-password');
    const transcript = store.addDocument(user, 'Transcript', 'education', 'Graduated with distinction in 2019.');
    store.createSession(user.id, 60_000);
    const model = store.createModel(user.id, 'Studies', ['education'], 3);
    store.trainModel(user, model.id, 1000);

    const exported = store.exportAccount(user);
    expect(exported.email).toBe('user@example.com');
    expect(exported.documents[0].content).toContain('distinction');
    expect(exported.models).toEqual([
      { ...store.getModel(user.id, model.id), documentIds: [transcript.id] },
    ]);
    expect(JSON.stringify(exported.models)).not.toContain('distinction');

    store.deleteAccount(user.id);
    expect(store.getUserById(user.id)).toBeUndefined();
    expect(db.prepare('SELECT COUNT(*) AS n FROM documents').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM chunks').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM models').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM model_documents').get()).toEqual({ n: 0 });
    expect(
      db.prepare('SELECT COUNT(*) AS n FROM audit_log WHERE user_id IS NOT NULL').get(),
    ).toEqual({ n: 0 });
  });
});

describe('models', () => {
  function setUp() {
    const db = openDatabase(':memory:');
    const store = new Store(db, generateDataKey());
    const owner = store.createUser('owner@example.com', 'a-very-long-password');
    const other = store.createUser('other@example.com', 'another-long-password');
    return { db, store, owner, other };
  }

  it('trains a model on the documents in its categories and stores it encrypted', () => {
    const { db, store, owner, other } = setUp();
    const payslip = store.addDocument(owner, 'Payslip', 'finance', 'Net pay was 4200 EUR in May.');
    const mortgage = store.addDocument(owner, 'Mortgage', 'finance', 'The mortgage rate is 3.4%.');
    store.addDocument(owner, 'Blood panel', 'health', 'HDL cholesterol was 62 mg/dL.');
    store.addDocument(other, 'Their payslip', 'finance', 'Net pay was 9000 EUR.');

    const created = store.createModel(owner.id, 'Money', ['finance'], 3);
    expect(created).toMatchObject({
      name: 'Money',
      categories: ['finance'],
      order: 3,
      status: 'untrained',
      trainedAt: null,
      trainedDocuments: 0,
      newDocuments: 2,
      report: null,
    });
    expect(store.loadModel(owner, created.id)).toBeUndefined();

    const trained = store.trainModel(owner, created.id, 1000);
    expect(trained).toMatchObject({ status: 'trained', trainedDocuments: 2, newDocuments: 0 });
    expect(trained?.trainedAt).toEqual(expect.any(String));
    expect(trained?.report).toMatchObject({ documents: 2, sentences: 2, words: 12 });
    const raw = db.prepare('SELECT artifact_encrypted FROM models WHERE id = ?').get(created.id) as {
      artifact_encrypted: string;
    };
    expect(raw.artifact_encrypted).not.toContain('mortgage');

    expect(store.loadModel(owner, created.id)?.predict('The mortgage ').words[0].word).toBe('rate');
    expect(store.modelDocuments(owner.id, created.id).map(({ id }) => id)).toEqual([
      mortgage.id,
      payslip.id,
    ]);
    expect(store.chunksForModel(owner, created.id).map(({ documentTitle }) => documentTitle)).toEqual([
      'Payslip',
      'Mortgage',
    ]);

    expect(store.getModel(other.id, created.id)).toBeUndefined();
    expect(store.listModels(other.id)).toEqual([]);
    expect(store.trainModel(other, created.id, 1000)).toBeUndefined();
    expect(store.loadModel(other, created.id)).toBeUndefined();
    expect(store.modelDocuments(other.id, created.id)).toEqual([]);
    expect(store.chunksForModel(other, created.id)).toEqual([]);

    store.addDocument(owner, 'Savings', 'finance', 'Savings grew by 5%.');
    store.addDocument(owner, 'Vaccines', 'health', 'Tetanus booster in 2023.');
    expect(store.getModel(owner.id, created.id)).toMatchObject({ status: 'stale', newDocuments: 1 });
    expect(store.listModels(owner.id).map(({ id }) => id)).toEqual([created.id]);
  });

  it('explains when a model cannot be trained, and keeps it unchanged', () => {
    const { store, owner } = setUp();
    const model = store.createModel(owner.id, 'Studies', ['education'], 2);
    expect(() => store.trainModel(owner, model.id, 1000)).toThrow(
      'There are no documents in these categories yet.',
    );
    store.addDocument(owner, 'Transcript', 'education', 'Graduated with distinction in 2019.');
    expect(() => store.trainModel(owner, model.id, 2)).toThrow(LanguageModelError);
    expect(store.getModel(owner.id, model.id)).toMatchObject({ status: 'untrained', newDocuments: 1 });
  });

  it('limits how many models each user may have', () => {
    const { store, owner, other } = setUp();
    for (let index = 0; index < MAX_MODELS; index += 1) {
      store.createModel(owner.id, `Model ${index}`, ['other'], 2);
    }
    expect(() => store.createModel(owner.id, 'One too many', ['other'], 2)).toThrow(
      `You can have up to ${MAX_MODELS} models.`,
    );
    expect(store.createModel(other.id, 'Theirs', ['other'], 2).name).toBe('Theirs');
  });

  it('clears every model that learned from a deleted document', () => {
    const { db, store, owner } = setUp();
    const payslip = store.addDocument(owner, 'Payslip', 'finance', 'Net pay was 4200 EUR.');
    store.addDocument(owner, 'Blood panel', 'health', 'HDL cholesterol was 62 mg/dL.');
    const money = store.createModel(owner.id, 'Money', ['finance'], 2);
    const everything = store.createModel(owner.id, 'Everything', ['finance', 'health'], 2);
    const health = store.createModel(owner.id, 'Health', ['health'], 2);
    [money, everything, health].forEach(({ id }) => store.trainModel(owner, id, 1000));

    expect(store.deleteDocument(owner, payslip.id)).toEqual({ clearedModels: 2 });
    for (const { id } of [money, everything]) {
      expect(store.getModel(owner.id, id)).toMatchObject({
        status: 'untrained',
        trainedAt: null,
        trainedDocuments: 0,
        report: null,
      });
      expect(store.loadModel(owner, id)).toBeUndefined();
    }
    expect(store.getModel(owner.id, everything.id)?.newDocuments).toBe(1);
    expect(store.getModel(owner.id, health.id)?.status).toBe('trained');
    expect(
      db.prepare("SELECT detail FROM audit_log WHERE action = 'slm.clear' ORDER BY id").all(),
    ).toEqual([{ detail: `model=${money.id}` }, { detail: `model=${everything.id}` }]);
  });

  it('deletes models only for their owner', () => {
    const { db, store, owner, other } = setUp();
    store.addDocument(owner, 'Notes', 'other', 'Some private notes.');
    const model = store.createModel(owner.id, 'Notes', ['other'], 2);
    store.trainModel(owner, model.id, 1000);
    expect(store.deleteModel(other.id, model.id)).toBe(false);
    expect(store.deleteModel(owner.id, model.id)).toBe(true);
    expect(store.deleteModel(owner.id, model.id)).toBe(false);
    expect(store.listModels(owner.id)).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM model_documents').get()).toEqual({ n: 0 });
    expect(store.listDocuments(owner.id)).toHaveLength(1);
  });
});
