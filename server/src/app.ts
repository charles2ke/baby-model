import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

import { loadConfig, type AppConfig } from './lib/config.js';
import { openDatabase, type Db } from './lib/db.js';
import { CATEGORIES, Store, type UserRow, type Category } from './lib/store.js';
import { IntegrationError, getIntegration, listIntegrations, runIntegration } from './lib/integrations.js';
import { askErgo, crossRegionOf, type Fetch } from './lib/ergo.js';
import { answerQuestion, NO_ANSWER, NO_MODEL_ANSWER, type Answer, type IndexedChunk } from './lib/model.js';
import { listSkills } from './lib/skills.js';
import { DEFAULT_ORDER, LanguageModelError, MAX_ORDER, MIN_ORDER } from './lib/slm.js';
import { isPlainText } from './lib/text.js';
import { safeEqual } from './lib/crypto.js';

export const SESSION_COOKIE = 'bm_session';

/**
 * Applies to every response, including `robots.txt`-ignoring scrapers and AI
 * crawlers: no indexing, no caching of snippets, no archive copies.
 */
export const ROBOTS_TAG =
  'noindex, nofollow, noarchive, nosnippet, noimageindex, notranslate, noai, noimageai';

const webRoot = path.resolve(fileURLToPath(new URL('../../web', import.meta.url)));

const credentialsSchema = z.object({
  email: z.string().email().max(320),
  password: z.string().min(12).max(200),
});

const passwordChangeSchema = z.object({
  currentPassword: z.string().min(1).max(200),
  newPassword: z.string().min(12).max(200),
});

const documentSchema = z.object({
  title: z.string().trim().min(1).max(200),
  category: z.enum(CATEGORIES),
  content: z.string().min(1),
});

const questionSchema = z.object({
  question: z.string().trim().min(3).max(500),
  modelId: z.number().int().positive().optional(),
});

const modelSchema = z.object({
  name: z.string().trim().min(1).max(80),
  categories: z
    .array(z.enum(CATEGORIES))
    .min(1)
    .max(CATEGORIES.length)
    .transform((chosen) => CATEGORIES.filter((category) => chosen.includes(category))),
  order: z.number().int().min(MIN_ORDER).max(MAX_ORDER).default(DEFAULT_ORDER),
});

const predictSchema = z.object({ text: z.string().max(500) });

const importSchema = z.object({
  content: z.string().min(1),
  title: z.string().trim().max(200).optional(),
  category: z.enum(CATEGORIES).optional(),
});

interface AuthenticatedRequest extends Request {
  user?: UserRow;
  sessionToken?: string;
  csrfToken?: string;
}

/** Minimal cookie parser: avoids an extra dependency for a single cookie. */
export function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0) {
      const key = part.slice(0, index).trim();
      const value = part.slice(index + 1).trim();
      try {
        cookies[key] = decodeURIComponent(value);
      } catch {
        cookies[key] = value;
      }
    }
  }
  return cookies;
}

export interface AppDeps {
  config?: AppConfig;
  db?: Db;
  /** Sends requests to Amazon Ergo; tests replace it. */
  fetch?: Fetch;
}

export function createApp(deps: AppDeps = {}): express.Express & { locals: { store: Store; db: Db } } {
  const config = deps.config ?? loadConfig();
  const db = deps.db ?? openDatabase(config.databaseFile);
  const store = new Store(db, config.masterKey);
  const fetchImpl = deps.fetch ?? fetch;

  const app = express();
  app.disable('x-powered-by');
  if (process.env.TRUST_PROXY === '1') {
    app.set('trust proxy', 1);
  }
  app.locals.store = store;
  app.locals.db = db;

  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: true,
        directives: {
          'default-src': ["'self'"],
          'script-src': ["'self'"],
          'style-src': ["'self'"],
          'img-src': ["'self'", 'data:'],
          'connect-src': ["'self'"],
          'form-action': ["'self'"],
          'frame-ancestors': ["'none'"],
          'object-src': ["'none'"],
          'base-uri': ["'none'"],
        },
      },
      referrerPolicy: { policy: 'no-referrer' },
    }),
  );
  app.use((_req, res, next) => {
    // User data must never be cached by proxies or the browser disk cache.
    res.setHeader('Cache-Control', 'no-store');
    // Nothing on this host may be indexed, archived, snippeted or used as
    // training data, by search engines or by AI crawlers.
    res.setHeader('X-Robots-Tag', ROBOTS_TAG);
    res.setHeader('Permissions-Policy', 'geolocation=(), camera=(), microphone=(), interest-cohort=()');
    next();
  });

  const globalLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: Number(process.env.GLOBAL_RATE_LIMIT ?? 300),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests, please slow down.' },
  });
  app.use(globalLimiter);

  app.use(express.json({ limit: config.maxUploadBytes }));

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: config.maxUploadBytes, files: 1 },
  });

  const askLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: Number(process.env.ASK_RATE_LIMIT ?? 30),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many questions, please try again shortly.' },
  });

  // Training holds the server for up to a second or so, bounded by
  // MAX_TRAINING_WORDS, so it is limited separately from other requests.
  const trainLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: Number(process.env.TRAIN_RATE_LIMIT ?? 10),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many training runs, please try again shortly.' },
  });

  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: Number(process.env.AUTH_RATE_LIMIT ?? 20),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many attempts, please try again later.' },
  });

  function setSessionCookie(res: Response, token: string, maxAgeMs: number): void {
    const attributes = [
      `${SESSION_COOKIE}=${token}`,
      'HttpOnly',
      'SameSite=Strict',
      'Path=/',
      `Max-Age=${Math.floor(maxAgeMs / 1000)}`,
    ];
    if (config.secureCookies) {
      attributes.push('Secure');
    }
    res.setHeader('Set-Cookie', attributes.join('; '));
  }

  function clearSessionCookie(res: Response): void {
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
  }

  function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    const session = token ? store.getSession(token) : undefined;
    const user = session ? store.getUserById(session.userId) : undefined;
    if (!session || !user) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    if (req.method !== 'GET') {
      const provided = String(req.get('x-csrf-token') ?? '');
      if (!safeEqual(provided, session.csrfToken)) {
        res.status(403).json({ error: 'Invalid CSRF token' });
        return;
      }
    }
    req.user = user;
    req.sessionToken = session.token;
    req.csrfToken = session.csrfToken;
    next();
  }

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  // Public, so that the sign-in page can say where questions are sent before
  // anyone trusts this server with a document.
  app.get('/api/ergo', (_req, res) => {
    if (!config.ergo) {
      res.json({ enabled: false });
      return;
    }
    const { model, baseUrl, location } = config.ergo;
    const crossRegion = crossRegionOf(model);
    res.json({
      enabled: true,
      model,
      host: new URL(baseUrl).host,
      ...(location ? { location } : {}),
      ...(crossRegion ? { crossRegion } : {}),
    });
  });

  app.post('/api/auth/register', authLimiter, (req, res) => {
    const parsed = credentialsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Email and a password of at least 12 characters are required' });
      return;
    }
    if (store.getUserByEmail(parsed.data.email)) {
      // Equalise the work with a real sign-up and stay vague, so that probing
      // this endpoint yields as little as possible about who has a vault here.
      // The result is deliberately discarded: only the scrypt cost matters.
      void store.authenticate(parsed.data.email, parsed.data.password);
      store.audit(null, 'auth.register_conflict');
      res.status(409).json({ error: 'That account could not be created' });
      return;
    }
    const user = store.createUser(parsed.data.email, parsed.data.password);
    const session = store.createSession(user.id, config.sessionTtlMs);
    setSessionCookie(res, session.token, config.sessionTtlMs);
    res.status(201).json({ email: user.email, csrfToken: session.csrfToken });
  });

  app.post('/api/auth/login', authLimiter, (req, res) => {
    const parsed = credentialsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid credentials' });
      return;
    }
    const user = store.authenticate(parsed.data.email, parsed.data.password);
    if (!user) {
      store.audit(null, 'auth.failed');
      res.status(401).json({ error: 'Invalid credentials' });
      return;
    }
    const session = store.createSession(user.id, config.sessionTtlMs);
    store.audit(user.id, 'auth.login');
    setSessionCookie(res, session.token, config.sessionTtlMs);
    res.json({ email: user.email, csrfToken: session.csrfToken });
  });

  app.post('/api/auth/logout', requireAuth, (req: AuthenticatedRequest, res) => {
    store.deleteSession(req.sessionToken as string);
    store.audit((req.user as UserRow).id, 'auth.logout');
    clearSessionCookie(res);
    res.json({ ok: true });
  });

  app.get('/api/auth/me', requireAuth, (req: AuthenticatedRequest, res) => {
    const user = req.user as UserRow;
    res.json({ email: user.email, csrfToken: req.csrfToken });
  });

  app.get('/api/documents', requireAuth, (req: AuthenticatedRequest, res) => {
    res.json({ documents: store.listDocuments((req.user as UserRow).id) });
  });

  app.post(
    '/api/documents',
    requireAuth,
    upload.single('file'),
    (req: AuthenticatedRequest, res) => {
      const body = req.body as Record<string, unknown>;
      let content = typeof body.content === 'string' ? body.content : '';
      let title = typeof body.title === 'string' ? body.title : '';
      if (req.file) {
        if (!isPlainText(req.file.buffer)) {
          res.status(415).json({ error: 'Only UTF-8 text documents are supported' });
          return;
        }
        content = req.file.buffer.toString('utf8');
        title = title || path.basename(req.file.originalname).slice(0, 200);
      }
      const parsed = documentSchema.safeParse({ title, category: body.category, content });
      if (!parsed.success) {
        res.status(400).json({ error: 'A title, a supported category and content are required' });
        return;
      }
      const document = store.addDocument(
        req.user as UserRow,
        parsed.data.title,
        parsed.data.category,
        parsed.data.content,
      );
      res.status(201).json({ document });
    },
  );

  app.get('/api/skills', requireAuth, (_req, res) => {
    res.json({ skills: listSkills() });
  });

  app.get('/api/integrations', requireAuth, (_req, res) => {
    res.json({ integrations: listIntegrations() });
  });

  /**
   * Imports an export file from a real-world provider. The conversion happens
   * here, in this process: no credentials are held for the provider and no
   * part of the file leaves the server.
   */
  app.post(
    '/api/integrations/:id/import',
    requireAuth,
    upload.single('file'),
    (req: AuthenticatedRequest, res) => {
      const integration = getIntegration(String(req.params.id));
      if (!integration) {
        res.status(404).json({ error: 'Unknown integration' });
        return;
      }
      const body = req.body as Record<string, unknown>;
      let content = typeof body.content === 'string' ? body.content : '';
      if (req.file) {
        if (!isPlainText(req.file.buffer)) {
          res.status(415).json({ error: 'Only UTF-8 text exports are supported' });
          return;
        }
        content = req.file.buffer.toString('utf8');
      }
      const parsed = importSchema.safeParse({
        content,
        title: typeof body.title === 'string' && body.title.trim() ? body.title : undefined,
        category: typeof body.category === 'string' && body.category ? body.category : undefined,
      });
      if (!parsed.success) {
        res.status(400).json({ error: 'An export file or its contents are required' });
        return;
      }
      let imported;
      try {
        imported = runIntegration(integration, parsed.data.content);
      } catch (error) {
        store.audit((req.user as UserRow).id, 'integration.rejected', `integration=${integration.id}`);
        res.status(422).json({ error: (error as IntegrationError).message });
        return;
      }
      const document = store.addDocument(
        req.user as UserRow,
        (parsed.data.title ?? imported.title).slice(0, 200),
        (parsed.data.category ?? integration.defaultCategory) as Category,
        imported.content,
      );
      store.audit((req.user as UserRow).id, 'integration.import', `integration=${integration.id}`);
      res.status(201).json({ document, integration: integration.id });
    },
  );

  app.get('/api/documents/:id', requireAuth, (req: AuthenticatedRequest, res) => {
    const id = Number(req.params.id);
    const document = Number.isInteger(id)
      ? store.getDocumentContent(req.user as UserRow, id)
      : undefined;
    if (!document) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }
    res.json({ document });
  });

  app.delete('/api/documents/:id', requireAuth, (req: AuthenticatedRequest, res) => {
    const id = Number(req.params.id);
    const deleted = Number.isInteger(id) ? store.deleteDocument(req.user as UserRow, id) : undefined;
    if (!deleted) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }
    res.json({ ok: true, clearedModels: deleted.clearedModels });
  });

  /**
   * Answers a question from these chunks. Amazon Ergo writes the answer when
   * it is configured; otherwise, or whenever Ergo gives no usable answer, the
   * answer is quoted from the documents. Also returns what to add to the
   * audit log, which records whether Ergo was asked but never what was sent.
   */
  async function answerFrom(
    question: string,
    chunks: IndexedChunk[],
    refusal: string,
  ): Promise<{ answer: Answer; audit?: string }> {
    const quote = (): Answer => answerQuestion(question, chunks, undefined, refusal);
    if (!config.ergo) {
      return { answer: quote() };
    }
    const result = await askErgo(question, chunks, config.ergo, refusal, fetchImpl);
    if (result.status === 'unmatched') {
      return { answer: quote() };
    }
    if (result.status === 'failed') {
      process.stderr.write(`Amazon Ergo gave no usable answer (${result.reason}); quoting the documents instead.\n`);
      return { answer: { ...quote(), ergo: { model: config.ergo.model, fallback: true } }, audit: 'ergo=failed' };
    }
    return { answer: result.answer, audit: `ergo=${result.status}` };
  }

  app.post('/api/ask', askLimiter, requireAuth, async (req: AuthenticatedRequest, res) => {
    const parsed = questionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'A question of at least 3 characters is required' });
      return;
    }
    const user = req.user as UserRow;
    const { question, modelId } = parsed.data;
    if (modelId === undefined) {
      const { answer, audit } = await answerFrom(question, store.chunksForUser(user), NO_ANSWER);
      if (!store.getUserById(user.id)) {
        res.status(401).json({ error: 'Authentication required' });
        return;
      }
      store.audit(user.id, 'model.ask', audit);
      res.json(answer);
      return;
    }
    // A model answers only from the documents it learned from, quoted and
    // cited exactly as an answer from every document would be.
    const model = store.getModel(user.id, modelId);
    if (!model) {
      res.status(404).json({ error: 'Model not found' });
      return;
    }
    if (model.status === 'untrained') {
      res.status(409).json({ error: 'Train this model before asking it.' });
      return;
    }
    const { answer, audit } = await answerFrom(
      question,
      store.chunksForModel(user, modelId),
      NO_MODEL_ANSWER,
    );
    if (!store.getUserById(user.id)) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    store.audit(user.id, 'model.ask', [`model=${modelId}`, audit].filter(Boolean).join(' '));
    res.json({ ...answer, model: { id: model.id, name: model.name } });
  });

  app.get('/api/models', requireAuth, (req: AuthenticatedRequest, res) => {
    res.json({ models: store.listModels((req.user as UserRow).id) });
  });

  app.post('/api/models', requireAuth, (req: AuthenticatedRequest, res) => {
    const parsed = modelSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: `A name, at least one category and a context of ${MIN_ORDER - 1} to ${MAX_ORDER - 1} words are required`,
      });
      return;
    }
    const { name, categories, order } = parsed.data;
    res.status(201).json({ model: store.createModel((req.user as UserRow).id, name, categories, order) });
  });

  app.get('/api/models/:id', requireAuth, (req: AuthenticatedRequest, res) => {
    const userId = (req.user as UserRow).id;
    const id = Number(req.params.id);
    const model = Number.isInteger(id) ? store.getModel(userId, id) : undefined;
    if (!model) {
      res.status(404).json({ error: 'Model not found' });
      return;
    }
    res.json({ model, documents: store.modelDocuments(userId, id) });
  });

  app.delete('/api/models/:id', requireAuth, (req: AuthenticatedRequest, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || !store.deleteModel((req.user as UserRow).id, id)) {
      res.status(404).json({ error: 'Model not found' });
      return;
    }
    res.json({ ok: true });
  });

  /**
   * Trains a model in this process on the documents in its categories. A
   * request the model cannot be trained for, such as one over the word limit,
   * is answered with 422 and an explanation by the error handler.
   */
  app.post('/api/models/:id/train', trainLimiter, requireAuth, (req: AuthenticatedRequest, res) => {
    const id = Number(req.params.id);
    const model = Number.isInteger(id)
      ? store.trainModel(req.user as UserRow, id, config.maxTrainingWords)
      : undefined;
    if (!model) {
      res.status(404).json({ error: 'Model not found' });
      return;
    }
    res.json({ model });
  });

  app.post('/api/models/:id/predict', requireAuth, (req: AuthenticatedRequest, res) => {
    const parsed = predictSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Text of at most 500 characters is required' });
      return;
    }
    const user = req.user as UserRow;
    const id = Number(req.params.id);
    const model = Number.isInteger(id) ? store.getModel(user.id, id) : undefined;
    if (!model) {
      res.status(404).json({ error: 'Model not found' });
      return;
    }
    const language = store.loadModel(user, id);
    if (!language) {
      res.status(409).json({ error: 'Train this model before trying it.' });
      return;
    }
    res.json(language.predict(parsed.data.text));
  });

  app.get('/api/account/export', requireAuth, (req: AuthenticatedRequest, res) => {
    res.json(store.exportAccount(req.user as UserRow));
  });

  /**
   * Changes the password once the current one is confirmed, so that a session
   * left open on a shared device cannot lock its owner out. Every session is
   * then signed out and this one is replaced, so a stolen session token stops
   * working along with the old password.
   */
  app.post('/api/account/password', authLimiter, requireAuth, (req: AuthenticatedRequest, res) => {
    const parsed = passwordChangeSchema.safeParse(req.body);
    if (!parsed.success) {
      res
        .status(400)
        .json({ error: 'Your current password and a new password of at least 12 characters are required' });
      return;
    }
    const user = req.user as UserRow;
    const { currentPassword, newPassword } = parsed.data;
    if (!store.authenticate(user.email, currentPassword)) {
      store.audit(user.id, 'auth.password_change_failed');
      res.status(403).json({ error: 'Your current password is incorrect' });
      return;
    }
    if (newPassword.normalize('NFKC') === currentPassword.normalize('NFKC')) {
      res.status(400).json({ error: 'The new password must be different from the current one' });
      return;
    }
    const signedOutSessions = store.changePassword(user.id, newPassword, req.sessionToken as string);
    const session = store.createSession(user.id, config.sessionTtlMs);
    setSessionCookie(res, session.token, config.sessionTtlMs);
    res.json({ csrfToken: session.csrfToken, signedOutSessions });
  });

  app.get('/api/account/sessions', requireAuth, (req: AuthenticatedRequest, res) => {
    res.json({ others: store.countOtherSessions((req.user as UserRow).id, req.sessionToken as string) });
  });

  app.delete('/api/account/sessions/others', requireAuth, (req: AuthenticatedRequest, res) => {
    res.json({
      signedOut: store.deleteOtherSessions((req.user as UserRow).id, req.sessionToken as string),
    });
  });

  app.delete('/api/account', requireAuth, (req: AuthenticatedRequest, res) => {
    store.deleteAccount((req.user as UserRow).id);
    clearSessionCookie(res);
    res.json({ ok: true });
  });

  app.use(express.static(webRoot, { index: 'index.html', maxAge: 0 }));

  app.use((req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((error: Error, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof LanguageModelError) {
      res.status(422).json({ error: error.message });
      return;
    }
    const status = error instanceof multer.MulterError ? 413 : 400;
    res.status(status).json({ error: status === 413 ? 'Upload too large' : 'Request could not be processed' });
  });

  return app as express.Express & { locals: { store: Store; db: Db } };
}
