#!/usr/bin/env node
/**
 * OAuth 2.0 クライアントを Firestore (oauthClients) に登録する管理スクリプト。
 *
 * 使用例:
 *   node scripts/register-oauth-client.mjs \
 *     --id chatgpt-hsk-coach \
 *     --name "ChatGPT HSK 学習コーチ" \
 *     --redirect "https://chat.openai.com/aip/g-xxxx/oauth/callback" \
 *     --redirect "https://chatgpt.com/aip/g-xxxx/oauth/callback"
 *
 * 事前条件:
 *   GOOGLE_APPLICATION_CREDENTIALS または `gcloud auth application-default login` で
 *   プロジェクト hsk-words-checker-261125 への認証が済んでいること。
 */
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const admin = require('../functions/node_modules/firebase-admin');

const args = process.argv.slice(2);
let clientId = '';
let clientName = '';
let publicClient = false;
let projectId = 'hsk-words-checker-261125';
const redirectUris = [];

for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--id') clientId = args[++i] ?? '';
  else if (a === '--name') clientName = args[++i] ?? '';
  else if (a === '--redirect') redirectUris.push(args[++i] ?? '');
  else if (a === '--public') publicClient = true;
  else if (a === '--project') projectId = args[++i] ?? projectId;
}

if (!clientId || !clientName || redirectUris.length === 0) {
  console.error(
    'Usage: node scripts/register-oauth-client.mjs --id <clientId> --name <displayName> --redirect <https://...> [--redirect ...] [--public]',
  );
  process.exit(1);
}

for (const u of redirectUris) {
  let parsed;
  try {
    parsed = new URL(u);
  } catch {
    console.error(`Invalid redirect URI: ${u}`);
    process.exit(1);
  }
  const isLocal =
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
  if (parsed.protocol !== 'https:' && !isLocal) {
    console.error(`Redirect URI must use HTTPS: ${u}`);
    process.exit(1);
  }
}

admin.initializeApp({ projectId });
const db = admin.firestore();

const clientSecret = publicClient
  ? null
  : crypto.randomBytes(32).toString('base64url');
const secretHash = clientSecret
  ? crypto.createHash('sha256').update(clientSecret, 'utf8').digest('hex')
  : undefined;

await db
  .collection('oauthClients')
  .doc(clientId)
  .set({
    name: clientName,
    ...(secretHash ? { secretHash } : {}),
    redirectUris,
    allowedScopes: ['progress:read'],
    enabled: true,
    requirePkce: publicClient,
    updatedAt: Date.now(),
  });

console.log('OAuth client registered successfully:');
console.log('  client_id    :', clientId);
console.log('  client_name  :', clientName);
console.log('  redirect_uris:', redirectUris);
console.log('  scopes       : progress:read');
if (clientSecret) {
  console.log('  client_secret:', clientSecret);
  console.log(
    '\n[IMPORTANT] client_secret is shown only once. Store it securely in your AI client settings.',
  );
} else {
  console.log('  auth_type    : Public client (PKCE S256 required)');
}
