import express, { NextFunction, Request, Response } from 'express';
import * as admin from 'firebase-admin';
import { onRequest } from 'firebase-functions/v2/https';
import { createOAuthRouter } from './oauth';
import { buildOpenApiSpec } from './openapi';
import { createStudyRouter } from './routes/study';

if (admin.apps.length === 0) {
  admin.initializeApp();
}

const DEFAULT_ISSUER = 'https://hsk-words-checker-261125.web.app';
const ALLOWED_CORS_ORIGINS = new Set<string>([
  'https://hsk-words-checker-261125.web.app',
  'https://hsk-words-checker-261125.firebaseapp.com',
  'https://chat.openai.com',
  'https://chatgpt.com',
  'https://claude.ai',
]);

// Lightweight in-memory sliding-window rate limiter per instance (60 req/min per IP)
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX_REQUESTS = 60;
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

function rateLimitMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const key = req.ip || 'unknown';
  const now = Date.now();
  const bucket = rateBuckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    rateBuckets.set(key, { count: 1, resetAt: now + RATE_WINDOW_MS });
    next();
    return;
  }
  bucket.count++;
  if (bucket.count > RATE_MAX_REQUESTS) {
    res
      .status(429)
      .set('Retry-After', String(Math.ceil((bucket.resetAt - now) / 1000)))
      .json({
        error: 'rate_limit_exceeded',
        error_description: 'Too many requests. Please retry shortly.',
      });
    return;
  }
  next();
}

export function createApp(
  db: admin.firestore.Firestore = admin.firestore(),
  auth: admin.auth.Auth = admin.auth(),
  issuer: string = process.env['OAUTH_ISSUER'] || DEFAULT_ISSUER,
): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Strict security headers on all API responses
  app.use((_req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('X-Frame-Options', 'DENY');
    res.set('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    next();
  });

  // Allow-listed CORS (no wildcard '*')
  app.use((req, res, next) => {
    const origin = req.header('origin');
    if (origin && ALLOWED_CORS_ORIGINS.has(origin)) {
      res.set('Access-Control-Allow-Origin', origin);
      res.set('Vary', 'Origin');
      res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  // Allow only GET, POST, OPTIONS
  app.use((req, res, next) => {
    if (!['GET', 'POST', 'OPTIONS'].includes(req.method)) {
      res.status(405).json({ error: 'method_not_allowed' });
      return;
    }
    next();
  });

  app.use(rateLimitMiddleware);
  app.use(express.json({ limit: '16kb' }));
  app.use(express.urlencoded({ extended: false, limit: '16kb' }));

  app.get('/api/v1/openapi.json', (_req, res) => {
    res
      .set('Cache-Control', 'public, max-age=300')
      .json(buildOpenApiSpec(issuer));
  });

  app.use(createOAuthRouter(db, auth, issuer));
  app.use(createStudyRouter(db, auth));

  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });

  // Generic error handler — never expose internal stack traces
  app.use((_err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    res.status(500).json({ error: 'server_error' });
  });

  return app;
}

const expressApp = createApp();

export const api = onRequest(
  {
    region: 'asia-northeast1',
    invoker: 'public',
    memory: '256MiB',
    timeoutSeconds: 30,
    maxInstances: 10,
  },
  expressApp,
);
