import { NextFunction, Request, Response, Router } from 'express';
import * as admin from 'firebase-admin';
import * as logger from 'firebase-functions/logger';
import {
  generateOpaqueToken,
  sha256Base64Url,
  sha256Hex,
  timingSafeEqualStr,
} from './crypto';
import { createIpRateLimiter, RateLimitTier } from './rate-limit';

export const ALLOWED_SCOPES = ['progress:read'] as const;
export type AllowedScope = (typeof ALLOWED_SCOPES)[number];

const AUTH_CODE_TTL_MS = 60 * 1000; // 60 seconds
const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000; // 1 hour
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const REFRESH_ROTATION_GRACE_MS = 60 * 1000; // 60 seconds
const DYNAMIC_CLIENT_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const DCR_RATE_WINDOW_MS = 60 * 60 * 1000; // 1 hour
const DCR_MAX_REGISTRATIONS_PER_HOUR = 5;

export interface OAuthClientRecord {
  name: string;
  secretHash?: string;
  redirectUris: string[];
  allowedScopes: string[];
  enabled: boolean;
  requirePkce?: boolean;
  isDynamic?: boolean;
  expiresAt?: number;
}

export interface OAuthAuthContext {
  uid: string;
  clientId: string;
  scopes: string[];
  tier?: RateLimitTier;
}

export interface AuthenticatedRequest extends Request {
  oauthAuth?: OAuthAuthContext;
}

export function parseAndValidateScopes(
  rawScope: unknown,
  clientAllowedScopes: string[],
): string[] | null {
  const allowedSet = new Set(
    clientAllowedScopes.filter((s) =>
      (ALLOWED_SCOPES as readonly string[]).includes(s),
    ),
  );
  if (rawScope === undefined || rawScope === null || rawScope === '') {
    return allowedSet.has('progress:read') ? ['progress:read'] : null;
  }
  if (typeof rawScope !== 'string') return null;
  const requested = rawScope
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (requested.length === 0) return null;
  for (const s of requested) {
    if (!allowedSet.has(s)) return null;
  }
  return Array.from(new Set(requested));
}

export function isValidRedirectUriFormat(redirectUri: string): boolean {
  if (typeof redirectUri !== 'string' || redirectUri.length > 512) return false;
  let parsed: URL;
  try {
    parsed = new URL(redirectUri);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  const isLocalDev =
    parsed.protocol === 'http:' &&
    (host === 'localhost' || host === '127.0.0.1');
  if (parsed.protocol !== 'https:' && !isLocalDev) {
    return false;
  }
  if (parsed.hash) return false;
  // Block cloud metadata / private IP ranges for non-localhost redirects
  if (
    !isLocalDev &&
    (/^(10\.|192\.168\.|169\.254\.|127\.|0\.)/.test(host) ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
      host === '[::1]')
  ) {
    return false;
  }
  return true;
}

export function isRedirectUriAllowed(
  redirectUri: string,
  allowedUris: string[],
): boolean {
  if (!isValidRedirectUriFormat(redirectUri)) return false;
  return allowedUris.includes(redirectUri);
}

function isClientActive(client: OAuthClientRecord): boolean {
  if (!client.enabled) return false;
  if (typeof client.expiresAt === 'number' && client.expiresAt <= Date.now()) {
    return false;
  }
  return true;
}

function extractClientCredentials(req: Request): {
  clientId: string | null;
  clientSecret: string | null;
} {
  const authHeader = req.header('authorization') ?? '';
  if (authHeader.startsWith('Basic ')) {
    try {
      const decoded = Buffer.from(authHeader.slice(6).trim(), 'base64').toString(
        'utf8',
      );
      const sep = decoded.indexOf(':');
      if (sep > 0) {
        return {
          clientId: decodeURIComponent(decoded.slice(0, sep)),
          clientSecret: decodeURIComponent(decoded.slice(sep + 1)),
        };
      }
    } catch {
      return { clientId: null, clientSecret: null };
    }
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  return {
    clientId: typeof body['client_id'] === 'string' ? body['client_id'] : null,
    clientSecret:
      typeof body['client_secret'] === 'string' ? body['client_secret'] : null,
  };
}

export function createOAuthMiddleware(
  db: admin.firestore.Firestore,
  requiredScope: AllowedScope,
) {
  return async (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    const authHeader = req.header('authorization') ?? '';
    if (!authHeader.startsWith('Bearer ')) {
      logger.warn('oauth_middleware_unauthorized', {
        reason: 'missing_bearer_token',
        path: req.path,
      });
      res
        .status(401)
        .set('WWW-Authenticate', 'Bearer realm="hsk-words-checker"')
        .json({ error: 'invalid_token', error_description: 'Missing Bearer token' });
      return;
    }

    const token = authHeader.slice(7).trim();
    if (!token || token.length > 512) {
      logger.warn('oauth_middleware_unauthorized', {
        reason: 'malformed_token',
        path: req.path,
      });
      res
        .status(401)
        .set('WWW-Authenticate', 'Bearer error="invalid_token"')
        .json({ error: 'invalid_token', error_description: 'Malformed token' });
      return;
    }

    try {
      const tokenHash = sha256Hex(token);
      const snap = await db.collection('oauthTokens').doc(tokenHash).get();
      if (!snap.exists) {
        logger.warn('oauth_middleware_unauthorized', {
          reason: 'token_not_found',
          path: req.path,
        });
        res
          .status(401)
          .set('WWW-Authenticate', 'Bearer error="invalid_token"')
          .json({ error: 'invalid_token', error_description: 'Token not found' });
        return;
      }

      const data = snap.data() as {
        type: string;
        uid: string;
        clientId: string;
        scope: string;
        expiresAt: number;
        revoked: boolean;
      };

      const now = Date.now();
      if (
        data.type !== 'access' ||
        data.revoked ||
        typeof data.expiresAt !== 'number' ||
        data.expiresAt <= now
      ) {
        const reason =
          data.type !== 'access'
            ? 'invalid_token_type'
            : data.revoked
              ? 'token_revoked'
              : 'token_expired';
        logger.warn('oauth_middleware_unauthorized', {
          reason,
          clientId: data.clientId,
          uid: data.uid,
          path: req.path,
          ...(typeof data.expiresAt === 'number' && data.expiresAt <= now
            ? { expiredAgoMs: now - data.expiresAt }
            : {}),
        });
        res
          .status(401)
          .set('WWW-Authenticate', 'Bearer error="invalid_token"')
          .json({
            error: 'invalid_token',
            error_description: 'Token expired or revoked',
          });
        return;
      }

      const scopes = (data.scope || '').split(/\s+/).filter(Boolean);
      if (!scopes.includes(requiredScope)) {
        logger.warn('oauth_middleware_forbidden', {
          reason: 'insufficient_scope',
          clientId: data.clientId,
          uid: data.uid,
          requiredScope,
          path: req.path,
        });
        res
          .status(403)
          .set(
            'WWW-Authenticate',
            `Bearer error="insufficient_scope", scope="${requiredScope}"`,
          )
          .json({
            error: 'insufficient_scope',
            error_description: `Required scope: ${requiredScope}`,
          });
        return;
      }

      req.oauthAuth = {
        uid: data.uid,
        clientId: data.clientId,
        scopes,
      };
      next();
    } catch (err) {
      logger.error('oauth_middleware_error', {
        path: req.path,
        error: err instanceof Error ? err.message : String(err),
      });
      res.status(500).json({ error: 'server_error' });
    }
  };
}

export function createOAuthRouter(
  db: admin.firestore.Firestore,
  auth: admin.auth.Auth,
  issuer: string,
  dcrMaxPerHour: number = DCR_MAX_REGISTRATIONS_PER_HOUR,
): Router {
  const router = Router();
  const dcrRateLimit = createIpRateLimiter(
    dcrMaxPerHour,
    DCR_RATE_WINDOW_MS,
    `Dynamic client registration limit (${dcrMaxPerHour}/hour) exceeded.`,
  );

  // RFC 8414 OAuth 2.0 Authorization Server Metadata
  router.get('/.well-known/oauth-authorization-server', (_req, res) => {
    res.set('Cache-Control', 'public, max-age=3600').json({
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      revocation_endpoint: `${issuer}/oauth/revoke`,
      registration_endpoint: `${issuer}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: [...ALLOWED_SCOPES],
      token_endpoint_auth_methods_supported: [
        'client_secret_post',
        'client_secret_basic',
        'none',
      ],
    });
  });

  // RFC 7591 Dynamic Client Registration (with strict guardrails)
  router.post('/oauth/register', dcrRateLimit, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = (req.body ?? {}) as Record<string, unknown>;

    const rawUris = body['redirect_uris'];
    if (
      !Array.isArray(rawUris) ||
      rawUris.length === 0 ||
      rawUris.length > 5 ||
      !rawUris.every((u) => typeof u === 'string' && isValidRedirectUriFormat(u.trim()))
    ) {
      res.status(400).json({
        error: 'invalid_redirect_uri',
        error_description:
          'redirect_uris must be an array of 1 to 5 valid HTTPS URLs (no fragments).',
      });
      return;
    }
    const redirectUris = Array.from(
      new Set(rawUris.map((u) => (u as string).trim())),
    );

    const rawName =
      typeof body['client_name'] === 'string' ? body['client_name'].trim() : '';
    if (rawName.length > 80) {
      res.status(400).json({
        error: 'invalid_client_metadata',
        error_description: 'client_name must be 80 characters or fewer.',
      });
      return;
    }
    const clientName = rawName || 'External AI Client';

    const rawAuthMethod =
      typeof body['token_endpoint_auth_method'] === 'string'
        ? body['token_endpoint_auth_method'].trim()
        : 'none';
    if (
      !['none', 'client_secret_post', 'client_secret_basic'].includes(
        rawAuthMethod,
      )
    ) {
      res.status(400).json({
        error: 'invalid_client_metadata',
        error_description:
          'Unsupported token_endpoint_auth_method. Use none, client_secret_post, or client_secret_basic.',
      });
      return;
    }

    if (body['scope'] !== undefined) {
      const validated = parseAndValidateScopes(body['scope'], [...ALLOWED_SCOPES]);
      if (!validated) {
        res.status(400).json({
          error: 'invalid_client_metadata',
          error_description: 'Only progress:read scope is supported.',
        });
        return;
      }
    }

    const isPublic = rawAuthMethod === 'none';
    const now = Date.now();
    const clientId = `dcr_${generateOpaqueToken(16)}`;
    const clientSecret = isPublic ? null : generateOpaqueToken(32);
    const expiresAt = now + DYNAMIC_CLIENT_TTL_MS;

    await db
      .collection('oauthClients')
      .doc(clientId)
      .set({
        name: clientName,
        ...(clientSecret ? { secretHash: sha256Hex(clientSecret) } : {}),
        redirectUris,
        allowedScopes: ['progress:read'],
        enabled: true,
        requirePkce: true,
        isDynamic: true,
        createdAt: now,
        expiresAt,
      });

    res.status(201).json({
      client_id: clientId,
      ...(clientSecret ? { client_secret: clientSecret } : {}),
      client_id_issued_at: Math.floor(now / 1000),
      ...(clientSecret
        ? { client_secret_expires_at: Math.floor(expiresAt / 1000) }
        : {}),
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: rawAuthMethod,
      scope: 'progress:read',
    });
  });

  // Consent page preflight: verify client_id & redirect_uri before showing consent UI
  router.get('/api/v1/oauth/client-info', async (req, res) => {
    const clientId =
      typeof req.query['client_id'] === 'string'
        ? req.query['client_id'].trim()
        : '';
    const redirectUri =
      typeof req.query['redirect_uri'] === 'string'
        ? req.query['redirect_uri'].trim()
        : '';
    const rawScope = req.query['scope'];

    if (!clientId || !redirectUri) {
      res.status(400).json({
        error: 'invalid_request',
        error_description: 'client_id and redirect_uri are required',
      });
      return;
    }

    const clientSnap = await db.collection('oauthClients').doc(clientId).get();
    if (!clientSnap.exists) {
      res.status(400).json({
        error: 'invalid_client',
        error_description: 'Unknown client_id',
      });
      return;
    }

    const client = clientSnap.data() as OAuthClientRecord;
    if (!isClientActive(client)) {
      res.status(400).json({
        error: 'invalid_client',
        error_description: 'Client is disabled or expired',
      });
      return;
    }

    if (!isRedirectUriAllowed(redirectUri, client.redirectUris ?? [])) {
      res.status(400).json({
        error: 'invalid_request',
        error_description: 'redirect_uri is not registered for this client',
      });
      return;
    }

    const scopes = parseAndValidateScopes(rawScope, client.allowedScopes ?? []);
    if (!scopes) {
      res.status(400).json({
        error: 'invalid_scope',
        error_description: 'Requested scope is not allowed',
      });
      return;
    }

    const redirectHost = new URL(redirectUri).host;
    res.json({
      clientId,
      clientName: client.name,
      scopes,
      requirePkce: Boolean(client.requirePkce || !client.secretHash),
      isDynamic: Boolean(client.isDynamic),
      redirectHost,
    });
  });

  // Issue authorization code after user authenticates with Firebase Auth and clicks Approve
  router.post('/api/v1/oauth/codes', async (req, res) => {
    const authHeader = req.header('authorization') ?? '';
    if (!authHeader.startsWith('Bearer ')) {
      res.status(401).json({
        error: 'unauthorized',
        error_description: 'Firebase ID token is required',
      });
      return;
    }

    let decodedToken: admin.auth.DecodedIdToken;
    try {
      decodedToken = await auth.verifyIdToken(authHeader.slice(7).trim(), true);
    } catch {
      res.status(401).json({
        error: 'unauthorized',
        error_description: 'Invalid or expired Firebase ID token',
      });
      return;
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const clientId =
      typeof body['client_id'] === 'string' ? body['client_id'].trim() : '';
    const redirectUri =
      typeof body['redirect_uri'] === 'string'
        ? body['redirect_uri'].trim()
        : '';
    const codeChallenge =
      typeof body['code_challenge'] === 'string'
        ? body['code_challenge'].trim()
        : '';
    const codeChallengeMethod =
      typeof body['code_challenge_method'] === 'string'
        ? body['code_challenge_method'].trim()
        : '';

    if (!clientId || !redirectUri) {
      res.status(400).json({ error: 'invalid_request' });
      return;
    }

    const clientSnap = await db.collection('oauthClients').doc(clientId).get();
    if (!clientSnap.exists) {
      res.status(400).json({ error: 'invalid_client' });
      return;
    }
    const client = clientSnap.data() as OAuthClientRecord;
    if (
      !isClientActive(client) ||
      !isRedirectUriAllowed(redirectUri, client.redirectUris ?? [])
    ) {
      res.status(400).json({ error: 'invalid_request' });
      return;
    }

    const scopes = parseAndValidateScopes(
      body['scope'],
      client.allowedScopes ?? [],
    );
    if (!scopes) {
      res.status(400).json({ error: 'invalid_scope' });
      return;
    }

    const pkceRequired = Boolean(client.requirePkce || !client.secretHash);
    if (pkceRequired && !codeChallenge) {
      res.status(400).json({
        error: 'invalid_request',
        error_description: 'PKCE code_challenge (S256) is required',
      });
      return;
    }
    if (codeChallenge) {
      if (codeChallengeMethod !== 'S256') {
        res.status(400).json({
          error: 'invalid_request',
          error_description: 'Only S256 code_challenge_method is supported',
        });
        return;
      }
      if (!/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)) {
        res.status(400).json({
          error: 'invalid_request',
          error_description: 'Invalid code_challenge format',
        });
        return;
      }
    }

    const code = generateOpaqueToken(32);
    const codeHash = sha256Hex(code);
    const now = Date.now();

    await db
      .collection('oauthCodes')
      .doc(codeHash)
      .set({
        uid: decodedToken.uid,
        clientId,
        redirectUri,
        scope: scopes.join(' '),
        ...(codeChallenge
          ? { codeChallenge, codeChallengeMethod: 'S256' }
          : {}),
        createdAt: now,
        expiresAt: now + AUTH_CODE_TTL_MS,
        used: false,
      });

    res.set('Cache-Control', 'no-store').json({
      code,
      expires_in: Math.floor(AUTH_CODE_TTL_MS / 1000),
    });
  });

  // OAuth 2.0 Token Endpoint (authorization_code & refresh_token)
  router.post('/oauth/token', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.set('Pragma', 'no-cache');

    const body = (req.body ?? {}) as Record<string, unknown>;
    const grantType =
      typeof body['grant_type'] === 'string' ? body['grant_type'] : '';
    const { clientId, clientSecret } = extractClientCredentials(req);

    if (!clientId) {
      logger.warn('oauth_token_client_rejected', {
        reason: 'missing_client_id',
        grantType,
      });
      res.status(401).json({
        error: 'invalid_client',
        error_description: 'Missing client_id',
      });
      return;
    }

    const clientSnap = await db.collection('oauthClients').doc(clientId).get();
    if (!clientSnap.exists) {
      logger.warn('oauth_token_client_rejected', {
        reason: 'unknown_client',
        clientId,
        grantType,
      });
      res.status(401).json({ error: 'invalid_client' });
      return;
    }
    const client = clientSnap.data() as OAuthClientRecord;
    if (!isClientActive(client)) {
      logger.warn('oauth_token_client_rejected', {
        reason: 'inactive_client',
        clientId,
        grantType,
      });
      res.status(401).json({ error: 'invalid_client' });
      return;
    }

    if (client.secretHash) {
      if (
        !clientSecret ||
        !timingSafeEqualStr(sha256Hex(clientSecret), client.secretHash)
      ) {
        logger.warn('oauth_token_client_rejected', {
          reason: 'invalid_client_secret',
          clientId,
          grantType,
        });
        res.status(401).json({ error: 'invalid_client' });
        return;
      }
    }

    if (grantType === 'authorization_code') {
      const code = typeof body['code'] === 'string' ? body['code'].trim() : '';
      const redirectUri =
        typeof body['redirect_uri'] === 'string'
          ? body['redirect_uri'].trim()
          : '';
      const codeVerifier =
        typeof body['code_verifier'] === 'string'
          ? body['code_verifier'].trim()
          : '';

      if (!code || !redirectUri) {
        logger.warn('oauth_token_rejected', {
          grantType,
          clientId,
          reason: 'missing_code_or_redirect_uri',
        });
        res.status(400).json({ error: 'invalid_request' });
        return;
      }

      const codeHash = sha256Hex(code);
      const codeRef = db.collection('oauthCodes').doc(codeHash);

      let codeData: {
        uid: string;
        clientId: string;
        redirectUri: string;
        scope: string;
        codeChallenge?: string;
        expiresAt: number;
        used: boolean;
      } | null = null;
      let codeRejectReason: string | null = null;

      try {
        codeData = await db.runTransaction(async (tx) => {
          const snap = await tx.get(codeRef);
          if (!snap.exists) {
            codeRejectReason = 'code_not_found';
            return null;
          }
          const d = snap.data() as NonNullable<typeof codeData>;
          if (d.used) {
            codeRejectReason = 'code_already_used';
            return null;
          }
          if (d.expiresAt <= Date.now()) {
            codeRejectReason = 'code_expired';
            return null;
          }
          if (d.clientId !== clientId || d.redirectUri !== redirectUri) {
            codeRejectReason = 'code_client_or_redirect_mismatch';
            return null;
          }
          tx.update(codeRef, { used: true, usedAt: Date.now() });
          return d;
        });
      } catch (err) {
        logger.error('oauth_token_error', {
          grantType,
          clientId,
          error: err instanceof Error ? err.message : String(err),
        });
        res.status(500).json({ error: 'server_error' });
        return;
      }

      if (!codeData) {
        logger.warn('oauth_token_rejected', {
          grantType,
          clientId,
          reason: codeRejectReason ?? 'invalid_grant',
        });
        res.status(400).json({
          error: 'invalid_grant',
          error_description: 'Authorization code is invalid, expired, or used',
        });
        return;
      }

      if (codeData.codeChallenge) {
        if (
          !codeVerifier ||
          !/^[A-Za-z0-9._~-]{43,128}$/.test(codeVerifier) ||
          !timingSafeEqualStr(
            sha256Base64Url(codeVerifier),
            codeData.codeChallenge,
          )
        ) {
          logger.warn('oauth_token_rejected', {
            grantType,
            clientId,
            uid: codeData.uid,
            reason: 'pkce_mismatch',
          });
          res.status(400).json({
            error: 'invalid_grant',
            error_description: 'PKCE code_verifier mismatch',
          });
          return;
        }
      }

      const familyId = generateOpaqueToken(16);
      const tokens = await issueTokenPair(
        db,
        codeData.uid,
        clientId,
        codeData.scope,
        familyId,
      );
      logger.info('oauth_token_issued', {
        grantType,
        clientId,
        uid: codeData.uid,
        familyId,
      });
      res.json(tokens);
      return;
    }

    if (grantType === 'refresh_token') {
      const refreshToken =
        typeof body['refresh_token'] === 'string'
          ? body['refresh_token'].trim()
          : '';
      if (!refreshToken) {
        logger.warn('oauth_token_rejected', {
          grantType,
          clientId,
          reason: 'missing_refresh_token',
        });
        res.status(400).json({ error: 'invalid_request' });
        return;
      }

      const rtHash = sha256Hex(refreshToken);
      const rtRef = db.collection('oauthTokens').doc(rtHash);

      let tokenDoc: {
        type: string;
        uid: string;
        clientId: string;
        scope: string;
        expiresAt: number;
        revoked: boolean;
        revokedReason?: string;
        rotatedAt?: number;
        graceUsed?: boolean;
        familyId: string;
      } | null = null;
      let reuseDetectedFamily: string | null = null;
      let rejectReason: string | null = null;
      let graceUsedRetry = false;

      try {
        tokenDoc = await db.runTransaction(async (tx) => {
          const now = Date.now();
          const snap = await tx.get(rtRef);
          if (!snap.exists) {
            rejectReason = 'token_not_found';
            return null;
          }
          const d = snap.data() as NonNullable<typeof tokenDoc>;
          if (d.type !== 'refresh' || d.clientId !== clientId) {
            rejectReason = 'invalid_token_type_or_client';
            return null;
          }
          if (d.expiresAt <= now) {
            rejectReason = 'refresh_token_expired';
            return null;
          }
          if (d.revoked) {
            // Allow a single retry of a just-rotated refresh token within the grace window
            // so transient network timeouts on /oauth/token do not revoke the whole family.
            const withinGrace =
              d.revokedReason === 'rotated' &&
              !d.graceUsed &&
              typeof d.rotatedAt === 'number' &&
              now - d.rotatedAt <= REFRESH_ROTATION_GRACE_MS;
            if (withinGrace) {
              graceUsedRetry = true;
              tx.update(rtRef, { graceUsed: true, graceUsedAt: now });
              return d;
            }
            reuseDetectedFamily = d.familyId;
            rejectReason = 'refresh_token_reused';
            return null;
          }
          tx.update(rtRef, {
            revoked: true,
            revokedReason: 'rotated',
            rotatedAt: now,
          });
          return d;
        });
      } catch (err) {
        logger.error('oauth_token_error', {
          grantType,
          clientId,
          error: err instanceof Error ? err.message : String(err),
        });
        res.status(500).json({ error: 'server_error' });
        return;
      }

      if (reuseDetectedFamily) {
        // Revoke entire token family on refresh token replay
        const familySnap = await db
          .collection('oauthTokens')
          .where('familyId', '==', reuseDetectedFamily)
          .get();
        const batch = db.batch();
        familySnap.forEach((doc) =>
          batch.update(doc.ref, {
            revoked: true,
            revokedReason: 'reuse_detected',
          }),
        );
        await batch.commit();
        logger.warn('oauth_refresh_reuse_detected', {
          clientId,
          familyId: reuseDetectedFamily,
          revokedCount: familySnap.size,
        });
      }

      if (!tokenDoc) {
        logger.warn('oauth_token_rejected', {
          grantType,
          clientId,
          reason: rejectReason ?? 'invalid_grant',
        });
        res.status(400).json({
          error: 'invalid_grant',
          error_description: 'Refresh token is invalid, expired, or revoked',
        });
        return;
      }

      const tokens = await issueTokenPair(
        db,
        tokenDoc.uid,
        clientId,
        tokenDoc.scope,
        tokenDoc.familyId,
      );
      logger.info('oauth_token_issued', {
        grantType,
        clientId,
        uid: tokenDoc.uid,
        familyId: tokenDoc.familyId,
        ...(graceUsedRetry ? { graceRetry: true } : {}),
      });
      res.json(tokens);
      return;
    }

    logger.warn('oauth_token_rejected', {
      grantType,
      clientId,
      reason: 'unsupported_grant_type',
    });
    res.status(400).json({ error: 'unsupported_grant_type' });
  });

  // RFC 7009 Token Revocation Endpoint
  router.post('/oauth/revoke', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const token = typeof body['token'] === 'string' ? body['token'].trim() : '';
    if (!token) {
      res.status(400).json({ error: 'invalid_request' });
      return;
    }

    const tokenHash = sha256Hex(token);
    const ref = db.collection('oauthTokens').doc(tokenHash);
    const snap = await ref.get();
    if (snap.exists) {
      const data = snap.data() as { familyId?: string };
      if (data.familyId) {
        const familySnap = await db
          .collection('oauthTokens')
          .where('familyId', '==', data.familyId)
          .get();
        const batch = db.batch();
        familySnap.forEach((doc) =>
          batch.update(doc.ref, {
            revoked: true,
            revokedReason: 'user_revoked',
          }),
        );
        await batch.commit();
      } else {
        await ref.update({ revoked: true, revokedReason: 'user_revoked' });
      }
    }

    res.status(200).json({ revoked: true });
  });

  return router;
}

async function issueTokenPair(
  db: admin.firestore.Firestore,
  uid: string,
  clientId: string,
  scope: string,
  familyId: string,
): Promise<{
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}> {
  const now = Date.now();
  const accessToken = generateOpaqueToken(32);
  const refreshToken = generateOpaqueToken(32);

  const batch = db.batch();
  batch.set(db.collection('oauthTokens').doc(sha256Hex(accessToken)), {
    type: 'access',
    uid,
    clientId,
    scope,
    familyId,
    createdAt: now,
    expiresAt: now + ACCESS_TOKEN_TTL_MS,
    revoked: false,
  });
  batch.set(db.collection('oauthTokens').doc(sha256Hex(refreshToken)), {
    type: 'refresh',
    uid,
    clientId,
    scope,
    familyId,
    createdAt: now,
    expiresAt: now + REFRESH_TOKEN_TTL_MS,
    revoked: false,
  });
  await batch.commit();

  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
    refresh_token: refreshToken,
    scope,
  };
}
