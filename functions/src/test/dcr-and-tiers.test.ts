import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import * as admin from 'firebase-admin';
import { sha256Base64Url } from '../crypto';
import { createApp } from '../index';

function createMockFirestore() {
  const store = new Map<string, Record<string, unknown>>();

  function makeDocRef(docPath: string) {
    return {
      path: docPath,
      collection(sub: string) {
        return makeColRef(`${docPath}/${sub}`);
      },
      async get() {
        const data = store.get(docPath);
        return {
          exists: data !== undefined,
          data: () => (data ? structuredClone(data) : undefined),
          ref: makeDocRef(docPath),
        };
      },
      async set(val: Record<string, unknown>) {
        store.set(docPath, structuredClone(val));
      },
      async update(patch: Record<string, unknown>) {
        const cur = store.get(docPath) ?? {};
        store.set(docPath, { ...cur, ...structuredClone(patch) });
      },
    };
  }

  function makeColRef(colPath: string) {
    return {
      doc(id: string) {
        return makeDocRef(`${colPath}/${id}`);
      },
      where() {
        return { async get() { return { forEach() {} }; } };
      },
    };
  }

  return {
    collection(name: string) {
      return makeColRef(name);
    },
    batch() {
      const ops: Array<() => Promise<void>> = [];
      return {
        set(ref: ReturnType<typeof makeDocRef>, val: Record<string, unknown>) {
          ops.push(() => ref.set(val));
        },
        update(ref: ReturnType<typeof makeDocRef>, val: Record<string, unknown>) {
          ops.push(() => ref.update(val));
        },
        async commit() {
          for (const op of ops) await op();
        },
      };
    },
    async runTransaction<T>(fn: (tx: {
      get: (ref: ReturnType<typeof makeDocRef>) => ReturnType<ReturnType<typeof makeDocRef>['get']>;
      update: (ref: ReturnType<typeof makeDocRef>, patch: Record<string, unknown>) => void;
    }) => Promise<T>): Promise<T> {
      const updates: Array<() => Promise<void>> = [];
      const tx = {
        get: (ref: ReturnType<typeof makeDocRef>) => ref.get(),
        update: (ref: ReturnType<typeof makeDocRef>, patch: Record<string, unknown>) => {
          updates.push(() => ref.update(patch));
        },
      };
      const result = await fn(tx);
      for (const u of updates) await u();
      return result;
    },
  } as unknown as admin.firestore.Firestore;
}

function createMockAuth() {
  return {
    async verifyIdToken(token: string) {
      if (token === 'std-fb-token') return { uid: 'std-uid' };
      if (token === 'owner-fb-token') return { uid: 'owner-uid' };
      throw new Error('invalid token');
    },
    async getUser(uid: string) {
      if (uid === 'owner-uid') {
        return {
          uid,
          displayName: 'Owner',
          email: 'owner@example.com',
          emailVerified: true,
        };
      }
      return {
        uid,
        displayName: 'Standard Learner',
        email: 'learner@example.com',
        emailVerified: true,
      };
    },
  } as unknown as admin.auth.Auth;
}

test('RFC 7591 Dynamic Client Registration and two-tier rate limiting (unlimited vs standard)', async () => {
  const db = createMockFirestore();
  const app = createApp(
    db,
    createMockAuth(),
    'https://hsk-words-checker-261125.web.app',
    {
      standardLimits: { perMinute: 2, perDay: 10 },
      unlimitedEmails: ['owner@example.com'],
      dcrMaxPerHour: 3,
    },
  );
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert(addr && typeof addr !== 'string');
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Metadata exposes registration_endpoint
    const metaRes = await fetch(`${base}/.well-known/oauth-authorization-server`);
    const meta = (await metaRes.json()) as { registration_endpoint: string };
    assert.equal(
      meta.registration_endpoint,
      'https://hsk-words-checker-261125.web.app/oauth/register',
    );

    // 2. Reject metadata/private IP redirect_uri
    const badDcr = await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Bad Client',
        redirect_uris: ['https://169.254.169.254/callback'],
      }),
    });
    assert.equal(badDcr.status, 400);

    // 3. Valid public client DCR
    const dcrRes = await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Self-Service AI',
        redirect_uris: ['https://example-ai.app/oauth/cb'],
        token_endpoint_auth_method: 'none',
      }),
    });
    assert.equal(dcrRes.status, 201);
    const dcr = (await dcrRes.json()) as {
      client_id: string;
      client_secret?: string;
      scope: string;
    };
    assert.ok(dcr.client_id.startsWith('dcr_'));
    assert.equal(dcr.client_secret, undefined);
    assert.equal(dcr.scope, 'progress:read');

    // 4. client-info returns isDynamic: true and redirectHost
    const infoRes = await fetch(
      `${base}/api/v1/oauth/client-info?client_id=${encodeURIComponent(dcr.client_id)}&redirect_uri=${encodeURIComponent('https://example-ai.app/oauth/cb')}`,
    );
    assert.equal(infoRes.status, 200);
    const info = (await infoRes.json()) as {
      isDynamic: boolean;
      redirectHost: string;
      requirePkce: boolean;
    };
    assert.equal(info.isDynamic, true);
    assert.equal(info.redirectHost, 'example-ai.app');
    assert.equal(info.requirePkce, true);

    // 5. DCR rate limit rejects 3rd registration in the same hour
    const dcr2 = await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Self-Service AI 2',
        redirect_uris: ['https://example-ai.app/oauth/cb2'],
        token_endpoint_auth_method: 'client_secret_post',
      }),
    });
    assert.equal(dcr2.status, 201);

    const dcr3 = await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Self-Service AI 3',
        redirect_uris: ['https://example-ai.app/oauth/cb3'],
      }),
    });
    assert.equal(dcr3.status, 429);

    const getAccessToken = async (fbToken: string): Promise<string> => {
      const verifier = 'v'.repeat(64);
      const challenge = sha256Base64Url(verifier);
      const cRes = await fetch(`${base}/api/v1/oauth/codes`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${fbToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          client_id: dcr.client_id,
          redirect_uri: 'https://example-ai.app/oauth/cb',
          code_challenge: challenge,
          code_challenge_method: 'S256',
        }),
      });
      assert.equal(cRes.status, 200);
      const { code } = (await cRes.json()) as { code: string };
      const tRes = await fetch(`${base}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: 'https://example-ai.app/oauth/cb',
          client_id: dcr.client_id,
          code_verifier: verifier,
        }),
      });
      assert.equal(tRes.status, 200);
      const tJson = (await tRes.json()) as { access_token: string };
      return tJson.access_token;
    };

    // 6. Standard tier user hits 429 on 3rd request (limit = 2/min)
    const stdToken = await getAccessToken('std-fb-token');
    const s1 = await fetch(`${base}/api/v1/me`, {
      headers: { Authorization: `Bearer ${stdToken}` },
    });
    assert.equal(s1.status, 200);
    assert.equal(s1.headers.get('x-ratelimit-tier'), 'standard');
    assert.equal(((await s1.json()) as { tier: string }).tier, 'standard');

    const s2 = await fetch(`${base}/api/v1/me`, {
      headers: { Authorization: `Bearer ${stdToken}` },
    });
    assert.equal(s2.status, 200);

    const s3 = await fetch(`${base}/api/v1/me`, {
      headers: { Authorization: `Bearer ${stdToken}` },
    });
    assert.equal(s3.status, 429);

    // 7. Unlimited tier user (owner@example.com) is NOT rate limited
    const ownerToken = await getAccessToken('owner-fb-token');
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${base}/api/v1/me`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('x-ratelimit-tier'), 'unlimited');
    }
  } finally {
    server.close();
  }
});
