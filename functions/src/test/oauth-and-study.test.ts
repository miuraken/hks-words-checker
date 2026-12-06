import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import test from 'node:test';
import * as admin from 'firebase-admin';
import { sha256Base64Url, sha256Hex, timingSafeEqualStr } from '../crypto';
import { createApp } from '../index';
import { isRedirectUriAllowed, parseAndValidateScopes } from '../oauth';

// Minimal in-memory Firestore mock supporting collections, subcollections, where(), batch(), runTransaction()
class MockDocRef {
  constructor(
    private readonly store: Map<string, Record<string, unknown>>,
    public readonly path: string,
  ) {}

  get id(): string {
    const parts = this.path.split('/');
    return parts[parts.length - 1];
  }

  collection(name: string): MockCollectionRef {
    return new MockCollectionRef(this.store, `${this.path}/${name}`);
  }

  async get() {
    const data = this.store.get(this.path);
    return {
      exists: data !== undefined,
      id: this.id,
      ref: this,
      data: () => (data ? structuredClone(data) : undefined),
    };
  }

  async set(data: Record<string, unknown>) {
    this.store.set(this.path, structuredClone(data));
  }

  async update(patch: Record<string, unknown>) {
    const cur = this.store.get(this.path);
    if (!cur) throw new Error(`Document not found: ${this.path}`);
    this.store.set(this.path, { ...cur, ...structuredClone(patch) });
  }
}

class MockQuery {
  constructor(
    private readonly store: Map<string, Record<string, unknown>>,
    private readonly prefix: string,
    private readonly filters: Array<{ field: string; value: unknown }> = [],
  ) {}

  where(field: string, _op: string, value: unknown): MockQuery {
    return new MockQuery(this.store, this.prefix, [
      ...this.filters,
      { field, value },
    ]);
  }

  async get() {
    const prefixSlash = `${this.prefix}/`;
    const docs: Array<{
      id: string;
      ref: MockDocRef;
      data: () => Record<string, unknown>;
    }> = [];
    for (const [docPath, val] of this.store.entries()) {
      if (!docPath.startsWith(prefixSlash)) continue;
      const rest = docPath.slice(prefixSlash.length);
      if (rest.includes('/')) continue; // direct children only
      const ok = this.filters.every((f) => val[f.field] === f.value);
      if (ok) {
        docs.push({
          id: rest,
          ref: new MockDocRef(this.store, docPath),
          data: () => structuredClone(val),
        });
      }
    }
    return {
      docs,
      forEach: (cb: (doc: (typeof docs)[number]) => void) => docs.forEach(cb),
    };
  }
}

class MockCollectionRef extends MockQuery {
  constructor(
    private readonly storeRef: Map<string, Record<string, unknown>>,
    private readonly colPath: string,
  ) {
    super(storeRef, colPath);
  }

  doc(id: string): MockDocRef {
    return new MockDocRef(this.storeRef, `${this.colPath}/${id}`);
  }
}

function createMockFirestore() {
  const store = new Map<string, Record<string, unknown>>();
  const db = {
    collection: (name: string) => new MockCollectionRef(store, name),
    batch: () => {
      const ops: Array<() => Promise<void>> = [];
      return {
        set: (ref: MockDocRef, data: Record<string, unknown>) =>
          ops.push(() => ref.set(data)),
        update: (ref: MockDocRef, data: Record<string, unknown>) =>
          ops.push(() => ref.update(data)),
        commit: async () => {
          for (const op of ops) await op();
        },
      };
    },
    runTransaction: async <T>(
      fn: (tx: {
        get: (ref: MockDocRef) => ReturnType<MockDocRef['get']>;
        update: (ref: MockDocRef, patch: Record<string, unknown>) => void;
      }) => Promise<T>,
    ): Promise<T> => {
      const updates: Array<() => Promise<void>> = [];
      const tx = {
        get: (ref: MockDocRef) => ref.get(),
        update: (ref: MockDocRef, patch: Record<string, unknown>) => {
          updates.push(() => ref.update(patch));
        },
      };
      const result = await fn(tx);
      for (const u of updates) await u();
      return result;
    },
  };
  return { db: db as unknown as admin.firestore.Firestore, store };
}

function createMockAuth() {
  const auth = {
    verifyIdToken: async (token: string) => {
      if (token === 'valid-firebase-id-token') {
        return { uid: 'user-123' };
      }
      throw new Error('Invalid ID token');
    },
    getUser: async (uid: string) => ({
      uid,
      displayName: 'Test Learner',
      email: 'secret@example.com',
    }),
  };
  return auth as unknown as admin.auth.Auth;
}

test('crypto helpers and redirect/scope validators', () => {
  assert.equal(timingSafeEqualStr('abc', 'abc'), true);
  assert.equal(timingSafeEqualStr('abc', 'abd'), false);
  assert.equal(timingSafeEqualStr('abc', 'abcd'), false);

  const allowed = ['https://chatgpt.com/aip/g-123/oauth/callback'];
  assert.equal(
    isRedirectUriAllowed('https://chatgpt.com/aip/g-123/oauth/callback', allowed),
    true,
  );
  assert.equal(
    isRedirectUriAllowed('https://evil.example.com/callback', allowed),
    false,
  );
  assert.equal(
    isRedirectUriAllowed('http://chatgpt.com/aip/g-123/oauth/callback', [
      'http://chatgpt.com/aip/g-123/oauth/callback',
    ]),
    false,
  );

  assert.deepEqual(parseAndValidateScopes(undefined, ['progress:read']), [
    'progress:read',
  ]);
  assert.equal(parseAndValidateScopes('progress:write', ['progress:read']), null);
});

test('full OAuth 2.0 Authorization Code + PKCE + REST API + rotation & revocation flow', async () => {
  const { db, store } = createMockFirestore();
  const auth = createMockAuth();

  const clientSecret = 'super-secret-client-value';
  const redirectUri = 'https://chatgpt.com/aip/g-test/oauth/callback';

  store.set('oauthClients/test-client', {
    name: 'Test AI Coach',
    secretHash: sha256Hex(clientSecret),
    redirectUris: [redirectUri],
    allowedScopes: ['progress:read'],
    enabled: true,
    requirePkce: true,
  });

  // Seed user progress, bookmark, and daily stats for user-123
  store.set('users/user-123/progress/tone_hsk1_1', {
    wordId: 'hsk1_1',
    mode: 'tone',
    level: 1,
    status: 'learning',
    streak: 0,
    totalAttempts: 2,
    correctCount: 0,
    lastResult: 'madamada',
    lastTestedAt: Date.now() - 3600_000,
    nextReviewAt: Date.now() - 60_000,
    archivedAt: null,
  });
  store.set('users/user-123/bookmarks/tone_1', {
    wordIds: ['hsk1_1'],
  });
  store.set('users/user-123/dailyStats/tone_1', {
    days: {
      '2026-12-01': { madamada: 1, nantonaku: 0, oboeta: 2, daijobu: 0 },
    },
  });

  const app = createApp(db, auth, 'https://hsk-words-checker-261125.web.app');
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Metadata & OpenAPI endpoints
    const metaRes = await fetch(`${base}/.well-known/oauth-authorization-server`);
    assert.equal(metaRes.status, 200);
    const meta = (await metaRes.json()) as { token_endpoint: string };
    assert.equal(
      meta.token_endpoint,
      'https://hsk-words-checker-261125.web.app/oauth/token',
    );

    const specRes = await fetch(`${base}/api/v1/openapi.json`);
    assert.equal(specRes.status, 200);
    const spec = (await specRes.json()) as { openapi: string };
    assert.equal(spec.openapi, '3.1.0');

    // 2. Unauthenticated call fails closed (401)
    const unauthRes = await fetch(`${base}/api/v1/summary`);
    assert.equal(unauthRes.status, 401);

    // 3. Issue authorization code with PKCE S256
    const verifier = 'a'.repeat(48);
    const challenge = sha256Base64Url(verifier);
    const codeRes = await fetch(`${base}/api/v1/oauth/codes`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid-firebase-id-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        client_id: 'test-client',
        redirect_uri: redirectUri,
        scope: 'progress:read',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      }),
    });
    assert.equal(codeRes.status, 200);
    const { code } = (await codeRes.json()) as { code: string };
    assert.ok(code.length > 20);

    // 4. Exchange code for access + refresh tokens
    const tokenRes = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: 'test-client',
        client_secret: clientSecret,
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }),
    });
    assert.equal(tokenRes.status, 200);
    const tokenData = (await tokenRes.json()) as {
      access_token: string;
      refresh_token: string;
      token_type: string;
    };
    assert.equal(tokenData.token_type, 'Bearer');

    // Code reuse must fail
    const replayCodeRes = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: 'test-client',
        client_secret: clientSecret,
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }),
    });
    assert.equal(replayCodeRes.status, 400);

    // 5. Call protected endpoints with Bearer token
    const meRes = await fetch(`${base}/api/v1/me`, {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    assert.equal(meRes.status, 200);
    const me = (await meRes.json()) as Record<string, unknown>;
    assert.equal(me['uid'], 'user-123');
    assert.equal(me['email'], undefined); // PII must not be exposed

    const summaryRes = await fetch(`${base}/api/v1/summary?mode=tone`, {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    assert.equal(summaryRes.status, 200);
    const summary = (await summaryRes.json()) as {
      levels: Array<{ level: number; learning: number; madamada: number; bookmarkCount: number }>;
    };
    assert.equal(summary.levels[0].learning, 1);
    assert.equal(summary.levels[0].madamada, 1);
    assert.equal(summary.levels[0].bookmarkCount, 1);

    const wordsRes = await fetch(
      `${base}/api/v1/words?mode=tone&level=1&status=due&result=madamada`,
      { headers: { Authorization: `Bearer ${tokenData.access_token}` } },
    );
    assert.equal(wordsRes.status, 200);
    const words = (await wordsRes.json()) as {
      totalMatched: number;
      items: Array<{ wordId: string; bookmarked: boolean; isDue: boolean }>;
    };
    assert.equal(words.totalMatched, 1);
    assert.equal(words.items[0].wordId, 'hsk1_1');
    assert.equal(words.items[0].bookmarked, true);
    assert.equal(words.items[0].isDue, true);

    const dailyRes = await fetch(`${base}/api/v1/stats/daily?mode=tone&level=1`, {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    assert.equal(dailyRes.status, 200);
    const daily = (await dailyRes.json()) as { days: Array<{ date: string; oboeta: number }> };
    assert.equal(daily.days.length, 1);
    assert.equal(daily.days[0].oboeta, 2);

    // 6. Refresh token rotation
    const refreshRes = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: 'test-client',
        client_secret: clientSecret,
        refresh_token: tokenData.refresh_token,
      }),
    });
    assert.equal(refreshRes.status, 200);
    const rotated = (await refreshRes.json()) as {
      access_token: string;
      refresh_token: string;
    };
    assert.notEqual(rotated.refresh_token, tokenData.refresh_token);

    // 6b. Grace period: single retry of just-rotated refresh_token succeeds
    const graceRetryRes = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: 'test-client',
        client_secret: clientSecret,
        refresh_token: tokenData.refresh_token,
      }),
    });
    assert.equal(graceRetryRes.status, 200);
    const graceRotated = (await graceRetryRes.json()) as {
      access_token: string;
      refresh_token: string;
    };
    assert.notEqual(graceRotated.refresh_token, tokenData.refresh_token);
    assert.notEqual(graceRotated.refresh_token, rotated.refresh_token);

    const graceMe = await fetch(`${base}/api/v1/me`, {
      headers: { Authorization: `Bearer ${graceRotated.access_token}` },
    });
    assert.equal(graceMe.status, 200);

    // 6c. Second retry of the same old refresh_token triggers reuse detection & revokes family
    const secondRetryRes = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: 'test-client',
        client_secret: clientSecret,
        refresh_token: tokenData.refresh_token,
      }),
    });
    assert.equal(secondRetryRes.status, 400);

    const afterReuseMe = await fetch(`${base}/api/v1/me`, {
      headers: { Authorization: `Bearer ${graceRotated.access_token}` },
    });
    assert.equal(afterReuseMe.status, 401);

    // 7. Revoke rotated token -> must return 401 afterwards, and no grace period on user-revoked refresh token
    const revokeRes = await fetch(`${base}/oauth/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: rotated.access_token }),
    });
    assert.equal(revokeRes.status, 200);

    const afterRevoke = await fetch(`${base}/api/v1/me`, {
      headers: { Authorization: `Bearer ${rotated.access_token}` },
    });
    assert.equal(afterRevoke.status, 401);

    const afterRevokeRefresh = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: 'test-client',
        client_secret: clientSecret,
        refresh_token: rotated.refresh_token,
      }),
    });
    assert.equal(afterRevokeRefresh.status, 400);
  } finally {
    server.close();
  }
});
