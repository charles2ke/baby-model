import type { Db, Statement } from './db.js';
import {
  decrypt,
  encrypt,
  generateDataKey,
  hashPassword,
  hashToken,
  randomToken,
  unwrapDataKey,
  verifyPassword,
} from './crypto.js';
import { chunkText } from './text.js';
import type { IndexedChunk } from './model.js';
import { LanguageModel, LanguageModelError, trainLanguageModel, type TrainingReport } from './slm.js';

export interface UserRow {
  id: number;
  email: string;
  password_hash: string;
  wrapped_key: string;
  created_at: string;
}

export interface SessionInfo {
  token: string;
  csrfToken: string;
  userId: number;
  expiresAt: number;
}

export interface DocumentSummary {
  id: number;
  title: string;
  category: string;
  byteSize: number;
  createdAt: string;
}

export interface StoredDocument extends DocumentSummary {
  content: string;
}

export const CATEGORIES = ['health', 'finance', 'professional', 'education', 'other'] as const;
export type Category = (typeof CATEGORIES)[number];

export interface ModelSummary {
  id: number;
  name: string;
  /** The categories of documents the model learns from. */
  categories: Category[];
  /** Words per n-gram: the model looks at the previous `order - 1` words. */
  order: number;
  /** `stale` once documents it has not learned from are added to its categories. */
  status: 'untrained' | 'trained' | 'stale';
  createdAt: string;
  trainedAt: string | null;
  /** Documents the model learned from. */
  trainedDocuments: number;
  /** Documents in its categories that it has not learned from yet. */
  newDocuments: number;
  report: TrainingReport | null;
}

/** Most models one user may have, which bounds the space their trained models take. */
export const MAX_MODELS = 10;

interface DocumentRow {
  id: number;
  title: string;
  category: string;
  byte_size: number;
  created_at: string;
}

interface ChunkRow {
  chunk_id: number;
  document_id: number;
  position: number;
  text_encrypted: string;
  title: string;
  category: string;
}

interface ModelRow {
  id: number;
  name: string;
  categories: string;
  ngram_order: number;
  created_at: string;
  trained_at: string | null;
  report: string | null;
  trained: number;
  trained_documents: number;
  new_documents: number;
}

function toDocumentSummary(row: DocumentRow): DocumentSummary {
  return {
    id: row.id,
    title: row.title,
    category: row.category,
    byteSize: row.byte_size,
    createdAt: row.created_at,
  };
}

function toModelSummary(row: ModelRow): ModelSummary {
  let status: ModelSummary['status'] = 'untrained';
  if (row.trained) {
    status = row.new_documents > 0 ? 'stale' : 'trained';
  }
  return {
    id: row.id,
    name: row.name,
    categories: JSON.parse(row.categories) as Category[],
    order: row.ngram_order,
    status,
    createdAt: row.created_at,
    trainedAt: row.trained_at,
    trainedDocuments: row.trained_documents,
    newDocuments: row.new_documents,
    report: row.report === null ? null : (JSON.parse(row.report) as TrainingReport),
  };
}

/**
 * Hash of a value nobody can authenticate against. Verifying against it makes
 * failed logins for unknown accounts as expensive as for existing ones.
 */
const DUMMY_PASSWORD_HASH = hashPassword(randomToken());

/** Normalises an email address for storage and lookup. */
export function normaliseEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** A model with how many documents it learned from and how many in its categories it has not. */
const MODEL_SUMMARY = `SELECT m.id, m.name, m.categories, m.ngram_order, m.created_at, m.trained_at, m.report,
    m.artifact_encrypted IS NOT NULL AS trained,
    (SELECT COUNT(*) FROM model_documents md WHERE md.model_id = m.id) AS trained_documents,
    (SELECT COUNT(*) FROM documents d
      WHERE d.user_id = m.user_id
        AND d.category IN (SELECT value FROM json_each(m.categories))
        AND d.id NOT IN (SELECT md.document_id FROM model_documents md WHERE md.model_id = m.id)
    ) AS new_documents
  FROM models m`;

/** Every statement the store runs, compiled once when the store is created. */
const SQL = {
  insertAudit: 'INSERT INTO audit_log (user_id, action, detail, created_at) VALUES (?, ?, ?, ?)',
  insertUser: 'INSERT INTO users (email, password_hash, wrapped_key, created_at) VALUES (?, ?, ?, ?)',
  selectUserByEmail: 'SELECT * FROM users WHERE email = ?',
  selectUserById: 'SELECT * FROM users WHERE id = ?',
  updatePassword: 'UPDATE users SET password_hash = ? WHERE id = ?',
  insertSession:
    'INSERT INTO sessions (token_hash, user_id, csrf_token, expires_at, created_at) VALUES (?, ?, ?, ?, ?)',
  selectSession: 'SELECT * FROM sessions WHERE token_hash = ?',
  deleteSession: 'DELETE FROM sessions WHERE token_hash = ?',
  deleteSessionsForUser: 'DELETE FROM sessions WHERE user_id = ?',
  countOtherSessions:
    'SELECT COUNT(*) AS count FROM sessions WHERE user_id = ? AND token_hash != ? AND expires_at > ?',
  deleteOtherSessions: 'DELETE FROM sessions WHERE user_id = ? AND token_hash != ?',
  insertDocument:
    'INSERT INTO documents (user_id, title, category, byte_size, content_encrypted, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  insertChunk: 'INSERT INTO chunks (document_id, user_id, position, text_encrypted) VALUES (?, ?, ?, ?)',
  listDocuments:
    'SELECT id, title, category, byte_size, created_at FROM documents WHERE user_id = ? ORDER BY id DESC',
  selectDocumentContent:
    'SELECT id, title, category, byte_size, content_encrypted, created_at FROM documents WHERE id = ? AND user_id = ?',
  deleteDocument: 'DELETE FROM documents WHERE id = ? AND user_id = ?',
  deleteChunksForDocument: 'DELETE FROM chunks WHERE document_id = ? AND user_id = ?',
  chunksForUser: `SELECT c.id AS chunk_id, c.document_id, c.position, c.text_encrypted, d.title, d.category
     FROM chunks c JOIN documents d ON d.id = c.document_id
     WHERE c.user_id = ? ORDER BY c.id`,
  deleteChunksForUser: 'DELETE FROM chunks WHERE user_id = ?',
  deleteDocumentsForUser: 'DELETE FROM documents WHERE user_id = ?',
  deleteUser: 'DELETE FROM users WHERE id = ?',
  anonymiseAudit: 'UPDATE audit_log SET user_id = NULL WHERE user_id = ?',
  exportDocuments:
    'SELECT id, title, category, byte_size, content_encrypted, created_at FROM documents WHERE user_id = ? ORDER BY id',
  insertModel:
    'INSERT INTO models (user_id, name, categories, ngram_order, created_at) VALUES (?, ?, ?, ?, ?)',
  countModels: 'SELECT COUNT(*) AS count FROM models WHERE user_id = ?',
  listModels: `${MODEL_SUMMARY} WHERE m.user_id = ? ORDER BY m.id DESC`,
  selectModel: `${MODEL_SUMMARY} WHERE m.id = ? AND m.user_id = ?`,
  selectModelArtifact: 'SELECT artifact_encrypted FROM models WHERE id = ? AND user_id = ?',
  documentsInCategories: `SELECT id, content_encrypted FROM documents
     WHERE user_id = ? AND category IN (SELECT value FROM json_each(?)) ORDER BY id`,
  updateModelTraining:
    'UPDATE models SET artifact_encrypted = ?, report = ?, trained_at = ? WHERE id = ? AND user_id = ?',
  clearModel:
    'UPDATE models SET artifact_encrypted = NULL, report = NULL, trained_at = NULL WHERE id = ? AND user_id = ?',
  insertModelDocument: 'INSERT INTO model_documents (model_id, document_id, user_id) VALUES (?, ?, ?)',
  deleteModelDocuments: 'DELETE FROM model_documents WHERE model_id = ? AND user_id = ?',
  modelDocuments: `SELECT d.id, d.title, d.category, d.byte_size, d.created_at
     FROM model_documents md JOIN documents d ON d.id = md.document_id
     WHERE md.model_id = ? AND md.user_id = ? ORDER BY d.id DESC`,
  modelsForDocument:
    'SELECT model_id FROM model_documents WHERE document_id = ? AND user_id = ? ORDER BY model_id',
  chunksForModel: `SELECT c.id AS chunk_id, c.document_id, c.position, c.text_encrypted, d.title, d.category
     FROM chunks c JOIN documents d ON d.id = c.document_id
     JOIN model_documents md ON md.document_id = c.document_id AND md.user_id = c.user_id
     WHERE md.model_id = ? AND c.user_id = ? ORDER BY c.id`,
  deleteModel: 'DELETE FROM models WHERE id = ? AND user_id = ?',
  deleteModelDocumentsForUser: 'DELETE FROM model_documents WHERE user_id = ?',
  deleteModelsForUser: 'DELETE FROM models WHERE user_id = ?',
  exportModelDocuments:
    'SELECT model_id, document_id FROM model_documents WHERE user_id = ? ORDER BY model_id, document_id',
} as const;

type StatementName = keyof typeof SQL;

export class Store {
  /**
   * SQL is compiled once per store instead of on every request: preparing a
   * statement is the dominant cost of these small queries.
   */
  private readonly statements: Record<StatementName, Statement>;

  constructor(
    private readonly db: Db,
    private readonly masterKey: Buffer,
  ) {
    this.statements = Object.fromEntries(
      Object.entries(SQL).map(([name, sql]) => [name, db.prepare(sql)]),
    ) as Record<StatementName, Statement>;
  }

  private statement(name: StatementName): Statement {
    return this.statements[name];
  }

  audit(userId: number | null, action: string, detail = ''): void {
    this.statement('insertAudit').run(userId, action, detail, new Date().toISOString());
  }

  createUser(email: string, password: string): UserRow {
    const dataKey = generateDataKey();
    const info = this.statement('insertUser')
      .run(
        normaliseEmail(email),
        hashPassword(password),
        encrypt(this.masterKey, dataKey.toString('base64')),
        new Date().toISOString(),
      );
    this.audit(Number(info.lastInsertRowid), 'user.register');
    return this.getUserById(Number(info.lastInsertRowid)) as UserRow;
  }

  getUserByEmail(email: string): UserRow | undefined {
    return this.statement('selectUserByEmail').get(normaliseEmail(email)) as UserRow | undefined;
  }

  getUserById(id: number): UserRow | undefined {
    return this.statement('selectUserById').get(id) as UserRow | undefined;
  }

  /** Verifies credentials without revealing whether the email exists. */
  authenticate(email: string, password: string): UserRow | undefined {
    const user = this.getUserByEmail(email);
    if (!user) {
      // Spend comparable time so that account enumeration is not possible.
      verifyPassword(password, DUMMY_PASSWORD_HASH);
      return undefined;
    }
    return verifyPassword(password, user.password_hash) ? user : undefined;
  }

  dataKeyFor(user: UserRow): Buffer {
    return unwrapDataKey(this.masterKey, user.wrapped_key);
  }

  createSession(userId: number, ttlMs: number): SessionInfo {
    const token = randomToken();
    const csrfToken = randomToken(24);
    const expiresAt = Date.now() + ttlMs;
    this.statement('insertSession')
      .run(hashToken(token), userId, csrfToken, expiresAt, new Date().toISOString());
    return { token, csrfToken, userId, expiresAt };
  }

  getSession(token: string): SessionInfo | undefined {
    const row = this.statement('selectSession').get(hashToken(token)) as
      | { token_hash: string; user_id: number; csrf_token: string; expires_at: number }
      | undefined;
    if (!row) {
      return undefined;
    }
    if (row.expires_at <= Date.now()) {
      this.deleteSession(token);
      return undefined;
    }
    return {
      token,
      csrfToken: row.csrf_token,
      userId: row.user_id,
      expiresAt: row.expires_at,
    };
  }

  deleteSession(token: string): void {
    this.statement('deleteSession').run(hashToken(token));
  }

  deleteSessionsForUser(userId: number): void {
    this.statement('deleteSessionsForUser').run(userId);
  }

  /** Counts the user's unexpired sessions other than the one holding `token`. */
  countOtherSessions(userId: number, token: string): number {
    const row = this.statement('countOtherSessions').get(userId, hashToken(token), Date.now()) as {
      count: number;
    };
    return row.count;
  }

  /**
   * Signs out every session of the user except the one holding `token`, and
   * returns how many of them were still active.
   */
  deleteOtherSessions(userId: number, token: string): number {
    const signedOut = this.db.transaction(() => {
      const active = this.countOtherSessions(userId, token);
      this.statement('deleteOtherSessions').run(userId, hashToken(token));
      return active;
    })();
    this.audit(userId, 'auth.logout_others', `sessions=${signedOut}`);
    return signedOut;
  }

  /**
   * Replaces the password and signs out every session of the user, the one
   * holding `token` included, so that a stolen session stops working along
   * with the old password. Data keys are wrapped with the master key rather
   * than derived from the password, so no document needs re-encrypting.
   * Returns how many of the user's other sessions were still active.
   */
  changePassword(userId: number, password: string, token: string): number {
    const passwordHash = hashPassword(password);
    const signedOut = this.db.transaction(() => {
      const active = this.countOtherSessions(userId, token);
      this.statement('updatePassword').run(passwordHash, userId);
      this.statement('deleteSessionsForUser').run(userId);
      return active;
    })();
    this.audit(userId, 'auth.password_change', `sessions=${signedOut}`);
    return signedOut;
  }

  addDocument(
    user: UserRow,
    title: string,
    category: Category,
    content: string,
  ): DocumentSummary {
    const dataKey = this.dataKeyFor(user);
    const createdAt = new Date().toISOString();
    const byteSize = Buffer.byteLength(content, 'utf8');
    const insertDocument = this.statement('insertDocument');
    const insertChunk = this.statement('insertChunk');
    const documentId = this.db.transaction(() => {
      const info = insertDocument.run(
        user.id,
        title,
        category,
        byteSize,
        encrypt(dataKey, content),
        createdAt,
      );
      const id = Number(info.lastInsertRowid);
      chunkText(content).forEach((chunk, index) => {
        insertChunk.run(id, user.id, index, encrypt(dataKey, chunk));
      });
      return id;
    })();
    this.audit(user.id, 'document.create', `document=${documentId}`);
    return { id: documentId, title, category, byteSize, createdAt };
  }

  listDocuments(userId: number): DocumentSummary[] {
    return (this.statement('listDocuments').all(userId) as DocumentRow[]).map(toDocumentSummary);
  }

  /** Returns a document only when it belongs to the requesting user. */
  getDocumentContent(user: UserRow, documentId: number): StoredDocument | undefined {
    const row = this.statement('selectDocumentContent').get(documentId, user.id) as
      | {
          id: number;
          title: string;
          category: string;
          byte_size: number;
          content_encrypted: string;
          created_at: string;
        }
      | undefined;
    if (!row) {
      return undefined;
    }
    return {
      id: row.id,
      title: row.title,
      category: row.category,
      byteSize: row.byte_size,
      createdAt: row.created_at,
      content: decrypt(this.dataKeyFor(user), row.content_encrypted),
    };
  }

  /**
   * Deletes a document and its chunks. Every model that learned from it is
   * cleared in the same transaction, so that nothing derived from the
   * document outlives it, and must be trained again. Returns how many models
   * were cleared, or `undefined` when the user has no such document.
   */
  deleteDocument(user: UserRow, documentId: number): { clearedModels: number } | undefined {
    const cleared = this.db.transaction(() => {
      const models = this.statement('modelsForDocument').all(documentId, user.id) as Array<{
        model_id: number;
      }>;
      if (this.statement('deleteDocument').run(documentId, user.id).changes === 0) {
        return undefined;
      }
      this.statement('deleteChunksForDocument').run(documentId, user.id);
      return models.map(({ model_id: modelId }) => {
        this.statement('clearModel').run(modelId, user.id);
        this.statement('deleteModelDocuments').run(modelId, user.id);
        return modelId;
      });
    })();
    if (!cleared) {
      return undefined;
    }
    this.audit(user.id, 'document.delete', `document=${documentId}`);
    cleared.forEach((modelId) => this.audit(user.id, 'slm.clear', `model=${modelId}`));
    return { clearedModels: cleared.length };
  }

  private decryptChunks(user: UserRow, rows: ChunkRow[]): IndexedChunk[] {
    const dataKey = this.dataKeyFor(user);
    return rows.map((row) => ({
      chunkId: row.chunk_id,
      documentId: row.document_id,
      documentTitle: row.title,
      category: row.category,
      position: row.position,
      text: decrypt(dataKey, row.text_encrypted),
    }));
  }

  /** Loads and decrypts every chunk owned by the given user. */
  chunksForUser(user: UserRow): IndexedChunk[] {
    return this.decryptChunks(user, this.statement('chunksForUser').all(user.id) as ChunkRow[]);
  }

  /** Loads and decrypts the chunks of the documents a model learned from. */
  chunksForModel(user: UserRow, modelId: number): IndexedChunk[] {
    return this.decryptChunks(
      user,
      this.statement('chunksForModel').all(modelId, user.id) as ChunkRow[],
    );
  }

  /** Creates an untrained model that will learn from the user's documents in `categories`. */
  createModel(userId: number, name: string, categories: Category[], order: number): ModelSummary {
    const id = this.db.transaction(() => {
      const { count } = this.statement('countModels').get(userId) as { count: number };
      if (count >= MAX_MODELS) {
        throw new LanguageModelError(
          `You can have up to ${MAX_MODELS} models. Delete one before creating another.`,
        );
      }
      const info = this.statement('insertModel').run(
        userId,
        name,
        JSON.stringify(categories),
        order,
        new Date().toISOString(),
      );
      return Number(info.lastInsertRowid);
    })();
    this.audit(userId, 'slm.create', `model=${id}`);
    return this.getModel(userId, id) as ModelSummary;
  }

  listModels(userId: number): ModelSummary[] {
    return (this.statement('listModels').all(userId) as ModelRow[]).map(toModelSummary);
  }

  /** Returns a model only when it belongs to the requesting user. */
  getModel(userId: number, modelId: number): ModelSummary | undefined {
    const row = this.statement('selectModel').get(modelId, userId) as ModelRow | undefined;
    return row ? toModelSummary(row) : undefined;
  }

  /** The documents a model learned from, newest first. */
  modelDocuments(userId: number, modelId: number): DocumentSummary[] {
    return (this.statement('modelDocuments').all(modelId, userId) as DocumentRow[]).map(
      toDocumentSummary,
    );
  }

  /**
   * Trains a model on every document now in its categories, replacing what it
   * learned before. The documents are decrypted only for the length of the
   * call, and the trained model is stored encrypted with the user's data key.
   * Throws a `LanguageModelError` when there is nothing to learn from, or
   * more than `maxWords` words.
   */
  trainModel(user: UserRow, modelId: number, maxWords: number): ModelSummary | undefined {
    const model = this.getModel(user.id, modelId);
    if (!model) {
      return undefined;
    }
    const dataKey = this.dataKeyFor(user);
    const rows = this.statement('documentsInCategories').all(
      user.id,
      JSON.stringify(model.categories),
    ) as Array<{ id: number; content_encrypted: string }>;
    if (rows.length === 0) {
      throw new LanguageModelError(
        'There are no documents in these categories yet. Add some, then train the model.',
      );
    }
    const { artifact, report } = trainLanguageModel(
      rows.map((row) => decrypt(dataKey, row.content_encrypted)),
      model.order,
      maxWords,
    );
    const insertModelDocument = this.statement('insertModelDocument');
    this.db.transaction(() => {
      this.statement('updateModelTraining').run(
        encrypt(dataKey, artifact),
        JSON.stringify(report),
        new Date().toISOString(),
        modelId,
        user.id,
      );
      this.statement('deleteModelDocuments').run(modelId, user.id);
      rows.forEach((row) => insertModelDocument.run(modelId, row.id, user.id));
    })();
    this.audit(user.id, 'slm.train', `model=${modelId} documents=${rows.length}`);
    return this.getModel(user.id, modelId);
  }

  /** Decrypts a trained model for the length of a request, or `undefined` when there is none. */
  loadModel(user: UserRow, modelId: number): LanguageModel | undefined {
    const row = this.statement('selectModelArtifact').get(modelId, user.id) as
      | { artifact_encrypted: string | null }
      | undefined;
    return row?.artifact_encrypted
      ? LanguageModel.fromArtifact(decrypt(this.dataKeyFor(user), row.artifact_encrypted))
      : undefined;
  }

  deleteModel(userId: number, modelId: number): boolean {
    const deleted = this.db.transaction(() => {
      this.statement('deleteModelDocuments').run(modelId, userId);
      return this.statement('deleteModel').run(modelId, userId).changes > 0;
    })();
    if (deleted) {
      this.audit(userId, 'slm.delete', `model=${modelId}`);
    }
    return deleted;
  }

  /** Deletes the account and everything derived from it (GDPR erasure). */
  deleteAccount(userId: number): void {
    this.db.transaction(() => {
      this.statement('deleteModelDocumentsForUser').run(userId);
      this.statement('deleteModelsForUser').run(userId);
      this.statement('deleteChunksForUser').run(userId);
      this.statement('deleteDocumentsForUser').run(userId);
      this.statement('deleteSessionsForUser').run(userId);
      this.statement('deleteUser').run(userId);
      this.statement('anonymiseAudit').run(userId);
    })();
    this.audit(null, 'account.delete', 'erased');
  }

  /**
   * Exports all data of a user for data-portability requests. Models are
   * listed with the documents they learned from, but not their n-gram tables,
   * which are derived from those documents and rebuilt by training again.
   */
  exportAccount(user: UserRow): {
    email: string;
    createdAt: string;
    documents: StoredDocument[];
    models: Array<ModelSummary & { documentIds: number[] }>;
  } {
    const dataKey = this.dataKeyFor(user);
    const rows = this.statement('exportDocuments').all(user.id) as Array<{
      id: number;
      title: string;
      category: string;
      byte_size: number;
      content_encrypted: string;
      created_at: string;
    }>;
    const links = this.statement('exportModelDocuments').all(user.id) as Array<{
      model_id: number;
      document_id: number;
    }>;
    this.audit(user.id, 'account.export');
    return {
      email: user.email,
      createdAt: user.created_at,
      documents: rows.map((row) => ({
        id: row.id,
        title: row.title,
        category: row.category,
        byteSize: row.byte_size,
        createdAt: row.created_at,
        content: decrypt(dataKey, row.content_encrypted),
      })),
      models: this.listModels(user.id).map((model) => ({
        ...model,
        documentIds: links
          .filter((link) => link.model_id === model.id)
          .map((link) => link.document_id),
      })),
    };
  }
}
