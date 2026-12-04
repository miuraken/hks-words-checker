import fs from 'node:fs';
import path from 'node:path';
import { NextFunction, Request, Response } from 'express';
import * as admin from 'firebase-admin';
import { AuthenticatedRequest } from './oauth';

export type RateLimitTier = 'unlimited' | 'standard';

export interface TierLimits {
  perMinute: number;
  perDay: number;
}

export const STANDARD_TIER_LIMITS: TierLimits = {
  perMinute: 20,
  perDay: 200,
};

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const ALLOWLIST_CACHE_TTL_MS = 5 * 60 * 1000;
const USER_TIER_CACHE_TTL_MS = 10 * 60 * 1000;

interface CounterBucket {
  count: number;
  resetAt: number;
}

export class TierRateLimiter {
  private readonly minuteBuckets = new Map<string, CounterBucket>();
  private readonly dayBuckets = new Map<string, CounterBucket>();
  private readonly userTierCache = new Map<
    string,
    { tier: RateLimitTier; expiresAt: number }
  >();
  private allowlistCache: { emails: Set<string>; expiresAt: number } | null =
    null;

  constructor(
    private readonly db: admin.firestore.Firestore,
    private readonly auth: admin.auth.Auth,
    private readonly limits: TierLimits = STANDARD_TIER_LIMITS,
    private readonly staticEmailsOverride?: string[],
  ) {}

  private loadLocalAllowlistEmails(): string[] {
    if (this.staticEmailsOverride) {
      return this.staticEmailsOverride;
    }
    const emails: string[] = [];

    // 1. Optional env var (comma-separated)
    const envRaw = process.env['UNLIMITED_TIER_EMAILS'] ?? '';
    for (const e of envRaw.split(',')) {
      const trimmed = e.trim().toLowerCase();
      if (trimmed) emails.push(trimmed);
    }

    // 2. Optional gitignored local file: functions/unlimited-users.json
    const localFile = path.resolve(__dirname, '..', 'unlimited-users.json');
    if (fs.existsSync(localFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(localFile, 'utf8')) as {
          emails?: unknown;
        };
        if (Array.isArray(parsed.emails)) {
          for (const item of parsed.emails) {
            if (typeof item === 'string' && item.trim()) {
              emails.push(item.trim().toLowerCase());
            }
          }
        }
      } catch {
        // Ignore malformed local file; fail closed to standard tier
      }
    }

    return emails;
  }

  private async getUnlimitedEmails(): Promise<Set<string>> {
    const now = Date.now();
    if (this.allowlistCache && this.allowlistCache.expiresAt > now) {
      return this.allowlistCache.emails;
    }

    const emails = new Set<string>(
      this.loadLocalAllowlistEmails().map((e) => e.toLowerCase()),
    );

    // 3. Optional Firestore allowlist (appConfig/rateLimits) so deploys from any machine work
    try {
      const snap = await this.db.collection('appConfig').doc('rateLimits').get();
      if (snap.exists) {
        const data = snap.data() as { unlimitedEmails?: unknown };
        if (Array.isArray(data.unlimitedEmails)) {
          for (const item of data.unlimitedEmails) {
            if (typeof item === 'string' && item.trim()) {
              emails.add(item.trim().toLowerCase());
            }
          }
        }
      }
    } catch {
      // Fall back to local/env allowlist if Firestore config doc is absent
    }

    this.allowlistCache = {
      emails,
      expiresAt: now + ALLOWLIST_CACHE_TTL_MS,
    };
    return emails;
  }

  async resolveUserTier(uid: string): Promise<RateLimitTier> {
    const now = Date.now();
    const cached = this.userTierCache.get(uid);
    if (cached && cached.expiresAt > now) {
      return cached.tier;
    }

    let tier: RateLimitTier = 'standard';
    try {
      const [userRecord, unlimitedEmails] = await Promise.all([
        this.auth.getUser(uid),
        this.getUnlimitedEmails(),
      ]);
      const email = userRecord.email?.trim().toLowerCase();
      if (email && userRecord.emailVerified && unlimitedEmails.has(email)) {
        tier = 'unlimited';
      }
    } catch {
      tier = 'standard';
    }

    this.userTierCache.set(uid, {
      tier,
      expiresAt: now + USER_TIER_CACHE_TTL_MS,
    });
    return tier;
  }

  middleware() {
    return async (
      req: AuthenticatedRequest,
      res: Response,
      next: NextFunction,
    ): Promise<void> => {
      const uid = req.oauthAuth?.uid;
      if (!uid) {
        next();
        return;
      }

      const tier = await this.resolveUserTier(uid);
      req.oauthAuth!.tier = tier;
      res.set('X-RateLimit-Tier', tier);

      if (tier === 'unlimited') {
        next();
        return;
      }

      const now = Date.now();

      // Minute bucket check
      let minBucket = this.minuteBuckets.get(uid);
      if (!minBucket || minBucket.resetAt <= now) {
        minBucket = { count: 0, resetAt: now + MINUTE_MS };
        this.minuteBuckets.set(uid, minBucket);
      }

      // Daily bucket check
      let dayBucket = this.dayBuckets.get(uid);
      if (!dayBucket || dayBucket.resetAt <= now) {
        dayBucket = { count: 0, resetAt: now + DAY_MS };
        this.dayBuckets.set(uid, dayBucket);
      }

      if (minBucket.count >= this.limits.perMinute) {
        const retryAfter = Math.max(1, Math.ceil((minBucket.resetAt - now) / 1000));
        res
          .status(429)
          .set('Retry-After', String(retryAfter))
          .set('X-RateLimit-Limit', String(this.limits.perMinute))
          .set('X-RateLimit-Remaining', '0')
          .json({
            error: 'rate_limit_exceeded',
            error_description: `Standard tier limit (${this.limits.perMinute} requests/minute) exceeded.`,
          });
        return;
      }

      if (dayBucket.count >= this.limits.perDay) {
        const retryAfter = Math.max(1, Math.ceil((dayBucket.resetAt - now) / 1000));
        res
          .status(429)
          .set('Retry-After', String(retryAfter))
          .set('X-RateLimit-Limit', String(this.limits.perDay))
          .set('X-RateLimit-Remaining', '0')
          .json({
            error: 'rate_limit_exceeded',
            error_description: `Standard tier daily limit (${this.limits.perDay} requests/day) exceeded.`,
          });
        return;
      }

      minBucket.count++;
      dayBucket.count++;
      res.set('X-RateLimit-Limit', String(this.limits.perMinute));
      res.set(
        'X-RateLimit-Remaining',
        String(Math.max(0, this.limits.perMinute - minBucket.count)),
      );
      next();
    };
  }
}

/**
 * Simple IP-based sliding window rate limiter for unauthenticated endpoints (e.g. DCR).
 */
export function createIpRateLimiter(
  maxRequests: number,
  windowMs: number,
  description: string,
) {
  const buckets = new Map<string, CounterBucket>();
  return (req: Request, res: Response, next: NextFunction): void => {
    const key = req.ip || 'unknown';
    const now = Date.now();
    const bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + windowMs });
      next();
      return;
    }
    bucket.count++;
    if (bucket.count > maxRequests) {
      res
        .status(429)
        .set('Retry-After', String(Math.max(1, Math.ceil((bucket.resetAt - now) / 1000))))
        .json({
          error: 'rate_limit_exceeded',
          error_description: description,
        });
      return;
    }
    next();
  };
}
