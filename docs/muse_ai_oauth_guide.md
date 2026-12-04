# HSK 語彙特訓 REST API / OAuth 2.0 クライアント連携指示書（Muse.ai 向け）

このドキュメントは、**HSK 語彙特訓フラッシュカード**（`https://hsk-words-checker-261125.web.app`）の学習進捗・学習中単語・ブックマーク・日次統計データへアクセスするための **OAuth 2.0 クライアント実装・接続指示書** です。そのまま Muse.ai へのプロンプト／仕様書として渡して利用できます。

---

## 1. 基本情報・ディスカバリー URL

| 項目 | 値 |
| :--- | :--- |
| **Base URL / Issuer** | `https://hsk-words-checker-261125.web.app` |
| **OAuth 2.0 Metadata (RFC 8414)** | `https://hsk-words-checker-261125.web.app/.well-known/oauth-authorization-server` |
| **OpenAPI 3.1 スキーマ** | `https://hsk-words-checker-261125.web.app/api/v1/openapi.json` |
| **認可方式** | OAuth 2.0 Authorization Code Flow（PKCE `S256` 対応） |
| **提供スコープ** | `progress:read`（読み取り専用） |
| **レート制限** | 60 リクエスト / 分（超過時 `429 Too Many Requests` + `Retry-After`） |

---

## 2. 事前準備（クライアント登録に必要な情報）

Muse.ai 側で OAuth 2.0 クライアントを用意する際、まず以下の2点を確定してサーバー管理者（本アプリ所有者）へ共有してください。

1. **コールバック URL (`redirect_uri`)**: 完全一致の HTTPS URL（フラグメント `#` 不可。ローカル開発時のみ `http://localhost` / `http://127.0.0.1` 可）
2. **クライアント種別**:
   - **Confidential Client**（サーバー側で `client_secret` を安全に保持できる場合）
   - **Public Client**（ブラウザ／ネイティブ等でシークレットを保持できない場合 → **PKCE `S256` 必須**）

### 管理者側のクライアント登録コマンド例
```bash
# Confidential Client の場合（client_secret が発行されます）
node scripts/register-oauth-client.mjs \
  --id muse-ai-hsk \
  --name "Muse.ai HSK 学習アシスタント" \
  --redirect "<Muse.ai のコールバック URL>"

# Public Client（PKCE 必須・client_secret なし）の場合
node scripts/register-oauth-client.mjs \
  --id muse-ai-hsk \
  --name "Muse.ai HSK 学習アシスタント" \
  --redirect "<Muse.ai のコールバック URL>" \
  --public
```
※ ブラウザから直接 API を呼び出す構成（フロントエンド直叩き）にする場合は、Muse.ai の Origin を [functions/src/index.ts](../functions/src/index.ts#L12-L18) の `ALLOWED_CORS_ORIGINS` に追加する必要があります（サーバー間通信の場合は不要）。

---

## 3. OAuth 2.0 認可フロー仕様

### Step 1: 認可リクエスト（ユーザーをブラウザでリダイレクト）
```text
GET https://hsk-words-checker-261125.web.app/oauth/authorize
```
| パラメータ | 必須 | 内容 |
| :--- | :---: | :--- |
| `response_type` | 必須 | `code` 固定 |
| `client_id` | 必須 | 登録済みのクライアント ID |
| `redirect_uri` | 必須 | 登録済みのコールバック URL（完全一致） |
| `scope` | 任意 | `progress:read`（省略時も `progress:read`） |
| `state` | 推奨 | CSRF 防止用のランダム文字列（コールバックにそのまま返却） |
| `code_challenge` | 条件付必須 | PKCE `BASE64URL(SHA256(code_verifier))`（Public Client は必須、Confidential Client でも推奨） |
| `code_challenge_method` | 条件付必須 | `S256` のみ対応（`code_challenge` 指定時は必須） |

- ユーザーが同意画面で Google ログイン＋「許可する」を押すと、以下へリダイレクトされます。
  - 成功時: `<redirect_uri>?code=<60秒有効のワンタイムコード>&state=<state>`
  - 拒否時: `<redirect_uri>?error=access_denied&state=<state>`

---

### Step 2: トークン交換（`authorization_code`）
```http
POST https://hsk-words-checker-261125.web.app/oauth/token
Content-Type: application/x-www-form-urlencoded
```
（※ `application/json` にも対応。Confidential Client の認証はボディの `client_id` / `client_secret` または `Authorization: Basic base64(client_id:client_secret)` の両方に対応。）

**リクエストボディ例:**
```text
grant_type=authorization_code
&code=<Step1で取得したcode>
&redirect_uri=<Step1と完全一致のredirect_uri>
&client_id=<client_id>
&client_secret=<Confidential Clientの場合>
&code_verifier=<PKCE使用時の43〜128文字のverifier>
```

**レスポンス例 (`200 OK`):**
```json
{
  "access_token": "<opaque_token>",
  "token_type": "Bearer",
  "expires_in": 3600,
  "refresh_token": "<opaque_refresh_token>",
  "scope": "progress:read"
}
```
- `code` の有効期限は **60 秒・1回限り** です。
- `access_token` の有効期限は **1 時間（3600 秒）**、`refresh_token` は **30 日** です。

---

### Step 3: トークン更新（`refresh_token` — ローテーション必須）
```http
POST https://hsk-words-checker-261125.web.app/oauth/token
Content-Type: application/x-www-form-urlencoded
```
```text
grant_type=refresh_token
&refresh_token=<現在のrefresh_token>
&client_id=<client_id>
&client_secret=<Confidential Clientの場合>
```
> [!IMPORTANT]
> **Refresh Token Rotation（リプレイ検知あり）**: 更新のたびに**新しい `access_token` と新しい `refresh_token`** が返却され、古い `refresh_token` は即座に無効化されます。クライアント側では必ず新しい `refresh_token` で上書き保存してください（古い `refresh_token` を再利用すると、セキュリティ保護のため同一ファミリーの全トークンが自動失効します）。

---

### Step 4: トークン失効（連携解除時 / RFC 7009）
```http
POST https://hsk-words-checker-261125.web.app/oauth/revoke
Content-Type: application/x-www-form-urlencoded

token=<access_token または refresh_token>
```

---

## 4. REST API エンドポイント仕様

すべてのデータ取得 API で以下のヘッダーを付与してください。
```http
Authorization: Bearer <access_token>
```

### ① 認証ユーザー情報
- **`GET /api/v1/me`**
- レスポンス例:
```json
{
  "uid": "xxxxxxxx",
  "displayName": "Ken",
  "scopes": ["progress:read"]
}
```

### ② HSK 1〜6級 学習進捗サマリー
- **`GET /api/v1/summary`**
- クエリパラメータ:
  - `mode`: `tone`（① 声調特訓・既定）または `audio`（② 音→概念）
- レスポンス例:
```json
{
  "mode": "tone",
  "generatedAt": "2026-12-04T05:40:00.000Z",
  "levels": [
    {
      "level": 1,
      "total": 153,
      "archived": 42,
      "learning": 28,
      "dueNow": 11,
      "unseen": 83,
      "madamada": 5,
      "nantonaku": 9,
      "oboeta": 14,
      "bookmarkCount": 6
    }
  ]
}
```

### ③ 単語・進捗リスト取得（学習補助のメイン API）
- **`GET /api/v1/words`**
- クエリパラメータ:
  | パラメータ | 値・範囲 | 既定値 | 説明 |
  | :--- | :--- | :---: | :--- |
  | `mode` | `tone` \| `audio` | `tone` | 学習モード |
  | `level` | `1`〜`6` | 全級 | HSK 級で絞り込み |
  | `status` | `learning` \| `due` \| `archived` \| `bookmarked` \| `unseen` \| `all` | `learning` | `due`＝復習期限到来済み、`bookmarked`＝ブックマーク済み |
  | `result` | `madamada` \| `nantonaku` \| `oboeta` \| `daijobu` | なし | 直近の自己評価で絞り込み（苦手抽出は `madamada` / `nantonaku`） |
  | `limit` | `1`〜`100` | `50` | 取得件数 |
  | `offset` | `0`〜`5000` | `0` | ページネーション開始位置 |
- ソート順: **復習期限到来 (`isDue: true`) かつ苦手評価 (`madamada` → `nantonaku` → `oboeta`)** が自動で先頭に並びます。
- レスポンス例:
```json
{
  "mode": "tone",
  "level": 1,
  "status": "due",
  "result": "madamada",
  "totalMatched": 5,
  "limit": 50,
  "offset": 0,
  "items": [
    {
      "wordId": "hsk1_88",
      "level": 1,
      "hanzi": "热",
      "pinyin": "rè",
      "meaning": "熱い、暑い",
      "bookmarked": true,
      "status": "learning",
      "isDue": true,
      "lastResult": "madamada",
      "streak": 0,
      "totalAttempts": 3,
      "correctCount": 1,
      "lastTestedAt": "2026-12-03T12:00:00.000Z",
      "nextReviewAt": "2026-12-03T12:01:00.000Z",
      "toneHints": [
        "「热（熱）」は「ねつ」と読める入声（次濁）なので、第4声です。"
      ]
    }
  ]
}
```

### ④ 日次累積学習推移
- **`GET /api/v1/stats/daily`**
- クエリパラメータ:
  - `mode`: `tone` \| `audio`（既定 `tone`）
  - `level`: `1`〜`6`（**必須**）
  - `days`: `1`〜`365`（既定 `30`）
- レスポンス例:
```json
{
  "mode": "tone",
  "level": 1,
  "days": [
    {
      "date": "2026-12-04",
      "madamada": 5,
      "nantonaku": 9,
      "oboeta": 14,
      "daijobu": 42
    }
  ]
}
```

---

## 5. エラーハンドリング要件（クライアント実装上の注意）

| HTTP ステータス | `error` | 推奨対応 |
| :---: | :--- | :--- |
| `400` | `invalid_request` / `invalid_grant` | パラメータ不備・認可コード期限切れ（60秒超）・リフレッシュトークン失効。再認可フローへ誘導 |
| `401` | `invalid_token` | `access_token` 期限切れまたは失効。`refresh_token` で更新して 1 回リトライし、失敗時は再認可 |
| `403` | `insufficient_scope` | `progress:read` スコープ不足 |
| `429` | `rate_limit_exceeded` | `Retry-After` 秒待機後にリトライ |

---

## 6. Muse.ai での推奨活用例
- **今日の復習・弱点集中ドリル**: `GET /api/v1/words?mode=tone&status=due&limit=20` や `result=madamada` で苦手語彙を取得し、ピンイン・声調クイズや短い中国語例文・会話練習を生成する。
- **ブックマーク単語の深掘り**: `GET /api/v1/words?status=bookmarked` でユーザーが印をつけた単語のニュアンス比較・類義語解説を行う。
- **学習ペースの振り返り**: `GET /api/v1/summary` と `GET /api/v1/stats/daily?level=N` で進捗を要約し、次に注力すべき HSK 級を提案する。
