import express, { NextFunction, Request, Response } from 'express';
import * as admin from 'firebase-admin';
import { onRequest } from 'firebase-functions/v2/https';
import { createOAuthRouter } from './oauth';
import { buildOpenApiSpec } from './openapi';
import {
  createIpRateLimiter,
  STANDARD_TIER_LIMITS,
  TierLimits,
  TierRateLimiter,
} from './rate-limit';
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

export interface AppOptions {
  standardLimits?: TierLimits;
  unlimitedEmails?: string[];
  dcrMaxPerHour?: number;
}

export function createApp(
  db: admin.firestore.Firestore = admin.firestore(),
  auth: admin.auth.Auth = admin.auth(),
  issuer: string = process.env['OAUTH_ISSUER'] || DEFAULT_ISSUER,
  options: AppOptions = {},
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

  // IP-level guard on OAuth token / revoke endpoints (data endpoints use per-user tiered rate limiting)
  const oauthIpLimit = createIpRateLimiter(
    60,
    60 * 1000,
    'Too many OAuth requests. Please retry shortly.',
  );
  app.use(['/oauth/token', '/oauth/revoke', '/api/v1/oauth'], oauthIpLimit);

  app.use(express.json({ limit: '16kb' }));
  app.use(express.urlencoded({ extended: false, limit: '16kb' }));

  app.get('/api/v1/openapi.json', (_req, res) => {
    res
      .set('Cache-Control', 'public, max-age=300')
      .json(buildOpenApiSpec(issuer));
  });

  const tierRateLimiter = new TierRateLimiter(
    db,
    auth,
    options.standardLimits ?? STANDARD_TIER_LIMITS,
    options.unlimitedEmails,
  );

  app.use(createOAuthRouter(db, auth, issuer, options.dcrMaxPerHour));
  app.use(createStudyRouter(db, auth, tierRateLimiter));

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
