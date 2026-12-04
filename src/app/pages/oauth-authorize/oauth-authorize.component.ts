import { HttpClient, HttpHeaders } from '@angular/common/http';
import { Component, OnInit, inject, signal } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { MatButtonModule } from '@angular/material/button';
import { MatCardModule } from '@angular/material/card';
import { MatIconModule } from '@angular/material/icon';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { firstValueFrom } from 'rxjs';
import { FirebaseService } from '../../services/firebase.service';

interface ClientInfoResponse {
  clientId: string;
  clientName: string;
  scopes: string[];
  requirePkce: boolean;
  isDynamic?: boolean;
  redirectHost?: string;
}

@Component({
  selector: 'app-oauth-authorize',
  standalone: true,
  imports: [
    MatButtonModule,
    MatCardModule,
    MatIconModule,
    MatProgressSpinnerModule,
  ],
  template: `
    <main class="oauth-main">
      <mat-card class="oauth-card" appearance="outlined">
        <div class="oauth-header">
          <mat-icon class="brand-icon">vpn_key</mat-icon>
          <h1>外部アプリ連携の許可</h1>
          <p class="subtitle">HSK 語彙特訓フラッシュカード</p>
        </div>

        @if (loading()) {
          <div class="center-box">
            <mat-spinner diameter="36" />
            <p>リクエストを検証中...</p>
          </div>
        } @else if (errorMessage()) {
          <div class="error-box" role="alert">
            <mat-icon>error_outline</mat-icon>
            <p>{{ errorMessage() }}</p>
          </div>
        } @else if (clientInfo(); as info) {
          <div class="client-box">
            @if (info.isDynamic) {
              <div class="dynamic-badge">
                <mat-icon>info_outline</mat-icon>
                <span>セルフサービス登録（未検証の外部アプリ）</span>
              </div>
            }
            <p class="client-lead">
              <strong>{{ info.clientName }}</strong> が、あなたの HSK
              学習データへのアクセスを要求しています。
            </p>
            @if (info.redirectHost) {
              <div class="redirect-host">
                接続先ドメイン: <code>{{ info.redirectHost }}</code>
              </div>
            }
            <div class="scope-box">
              <div class="scope-title">付与される権限（読み取り専用）</div>
              <ul>
                <li>HSK 1〜6級の習得状況サマリーの閲覧</li>
                <li>学習中・復習待ち・ブックマーク済み単語リストの閲覧</li>
                <li>日次累積学習推移データの閲覧</li>
              </ul>
            </div>
            <p class="security-note">
              ※ 学習データの変更・削除や Google アカウント情報（メール等）へのアクセス権限は付与されません。
            </p>
          </div>

          @if (!fb.user()) {
            <div class="action-area">
              <p class="login-hint">
                連携を続けるには、学習データを同期している Google アカウントでログインしてください。
              </p>
              <button
                mat-flat-button
                color="primary"
                class="full-btn"
                [disabled]="submitting()"
                (click)="onGoogleLogin()"
              >
                <mat-icon>login</mat-icon>
                Google でログイン
              </button>
            </div>
          } @else {
            <div class="signed-in-note">
              ログイン中: <strong>{{ fb.user()?.displayName || '学習ユーザー' }}</strong>
            </div>
            <div class="button-row">
              <button
                mat-stroked-button
                type="button"
                [disabled]="submitting()"
                (click)="onDeny()"
              >
                キャンセル
              </button>
              <button
                mat-flat-button
                color="primary"
                type="button"
                [disabled]="submitting()"
                (click)="onApprove()"
              >
                @if (submitting()) {
                  処理中...
                } @else {
                  許可する
                }
              </button>
            </div>
          }
        }
      </mat-card>
    </main>
  `,
  styles: `
    .oauth-main {
      min-height: 100dvh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px 16px;
    }
    .oauth-card {
      width: 100%;
      max-width: 460px;
      padding: 24px 20px;
      border-radius: 20px;
      background: var(--surface-bg);
      display: flex;
      flex-direction: column;
      gap: 16px;
    }
    .oauth-header {
      text-align: center;
      h1 {
        margin: 8px 0 2px;
        font-size: 1.2rem;
        font-weight: 700;
      }
      .subtitle {
        margin: 0;
        font-size: 0.82rem;
        color: var(--text-secondary);
      }
    }
    .brand-icon {
      font-size: 36px;
      width: 36px;
      height: 36px;
      color: var(--accent-primary);
    }
    .center-box {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 12px;
      padding: 24px 0;
      color: var(--text-secondary);
    }
    .error-box {
      display: flex;
      align-items: flex-start;
      gap: 10px;
      padding: 12px 14px;
      border-radius: 12px;
      background: var(--pill-madamada-bg);
      color: var(--pill-madamada-fg);
      p {
        margin: 0;
        font-size: 0.88rem;
        line-height: 1.5;
      }
    }
    .client-box {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .dynamic-badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 6px 10px;
      border-radius: 10px;
      background: var(--pill-nantonaku-bg);
      color: var(--pill-nantonaku-fg);
      font-size: 0.78rem;
      font-weight: 600;
      mat-icon {
        font-size: 16px;
        width: 16px;
        height: 16px;
      }
    }
    .redirect-host {
      font-size: 0.8rem;
      color: var(--text-secondary);
      code {
        background: var(--surface-subtle);
        padding: 2px 6px;
        border-radius: 6px;
        font-weight: 600;
        color: var(--text-primary);
      }
    }
    .client-lead {
      margin: 0;
      font-size: 0.92rem;
      line-height: 1.5;
    }
    .scope-box {
      background: var(--surface-subtle);
      border-radius: 12px;
      padding: 12px 14px;
      ul {
        margin: 6px 0 0;
        padding-left: 18px;
        font-size: 0.84rem;
        color: var(--text-secondary);
        display: flex;
        flex-direction: column;
        gap: 4px;
      }
    }
    .scope-title {
      font-size: 0.8rem;
      font-weight: 700;
      color: var(--accent-heading);
    }
    .security-note {
      margin: 0;
      font-size: 0.76rem;
      color: var(--text-muted);
      line-height: 1.45;
    }
    .action-area {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .login-hint {
      margin: 0;
      font-size: 0.82rem;
      color: var(--text-secondary);
    }
    .full-btn {
      width: 100%;
      height: 44px;
      border-radius: 22px;
    }
    .signed-in-note {
      font-size: 0.82rem;
      color: var(--text-secondary);
      text-align: center;
    }
    .button-row {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px;
      button {
        height: 44px;
        border-radius: 22px;
      }
    }
  `,
})
export class OAuthAuthorizeComponent implements OnInit {
  readonly fb = inject(FirebaseService);
  private readonly route = inject(ActivatedRoute);
  private readonly http = inject(HttpClient);

  readonly loading = signal(true);
  readonly submitting = signal(false);
  readonly errorMessage = signal<string | null>(null);
  readonly clientInfo = signal<ClientInfoResponse | null>(null);

  private clientId = '';
  private redirectUri = '';
  private state = '';
  private scope = 'progress:read';
  private codeChallenge = '';
  private codeChallengeMethod = '';

  async ngOnInit(): Promise<void> {
    const qp = this.route.snapshot.queryParamMap;
    const responseType = qp.get('response_type') ?? '';
    this.clientId = (qp.get('client_id') ?? '').trim();
    this.redirectUri = (qp.get('redirect_uri') ?? '').trim();
    this.state = qp.get('state') ?? '';
    this.scope = (qp.get('scope') ?? 'progress:read').trim() || 'progress:read';
    this.codeChallenge = (qp.get('code_challenge') ?? '').trim();
    this.codeChallengeMethod = (qp.get('code_challenge_method') ?? '').trim();

    if (responseType !== 'code' || !this.clientId || !this.redirectUri) {
      this.errorMessage.set(
        'OAuth リクエストパラメータが不正です（response_type=code, client_id, redirect_uri が必要です）。',
      );
      this.loading.set(false);
      return;
    }

    try {
      const params = new URLSearchParams({
        client_id: this.clientId,
        redirect_uri: this.redirectUri,
        scope: this.scope,
      });
      const info = await firstValueFrom(
        this.http.get<ClientInfoResponse>(
          `/api/v1/oauth/client-info?${params.toString()}`,
        ),
      );

      if (info.requirePkce && !this.codeChallenge) {
        this.errorMessage.set(
          'このクライアントでは PKCE (code_challenge, S256) が必須です。',
        );
        return;
      }
      if (this.codeChallenge && this.codeChallengeMethod !== 'S256') {
        this.errorMessage.set('PKCE は S256 方式のみ対応しています。');
        return;
      }

      this.clientInfo.set(info);
    } catch {
      this.errorMessage.set(
        'クライアント情報またはリダイレクト先 URL の検証に失敗しました。管理者に登録内容をご確認ください。',
      );
    } finally {
      this.loading.set(false);
    }
  }

  async onGoogleLogin(): Promise<void> {
    this.submitting.set(true);
    try {
      await this.fb.signInWithGoogle();
    } catch {
      this.errorMessage.set('Google ログインに失敗しました。もう一度お試しください。');
    } finally {
      this.submitting.set(false);
    }
  }

  async onApprove(): Promise<void> {
    const user = this.fb.user();
    if (!user || !this.clientInfo()) return;

    this.submitting.set(true);
    try {
      const idToken = await user.getIdToken(true);
      const headers = new HttpHeaders({
        Authorization: `Bearer ${idToken}`,
      });
      const res = await firstValueFrom(
        this.http.post<{ code: string }>(
          '/api/v1/oauth/codes',
          {
            client_id: this.clientId,
            redirect_uri: this.redirectUri,
            scope: this.scope,
            ...(this.codeChallenge
              ? {
                  code_challenge: this.codeChallenge,
                  code_challenge_method: this.codeChallengeMethod,
                }
              : {}),
          },
          { headers },
        ),
      );

      const url = new URL(this.redirectUri);
      url.searchParams.set('code', res.code);
      if (this.state) {
        url.searchParams.set('state', this.state);
      }
      window.location.assign(url.toString());
    } catch {
      this.errorMessage.set('認可コードの発行に失敗しました。もう一度お試しください。');
      this.submitting.set(false);
    }
  }

  onDeny(): void {
    if (!this.clientInfo()) return;
    const url = new URL(this.redirectUri);
    url.searchParams.set('error', 'access_denied');
    if (this.state) {
      url.searchParams.set('state', this.state);
    }
    window.location.assign(url.toString());
  }
}
