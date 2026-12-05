import { Injectable } from '@angular/core';
import {
  HskLevel,
  LevelSummary,
  NormalizedScore,
  SelfScore,
  SessionCard,
  StudyMode,
  VocabWord,
  WordProgress,
} from '../models/vocab.model';

const ONE_MINUTE_MS = 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_SESSION_SIZE = 15;
export const MAX_REVIEW_PER_SESSION = 10;
export const DEFAULT_EASE_FACTOR = 2.5;
const MIN_EASE_FACTOR = 1.3;
const MAX_EASE_FACTOR = 3.0;
const MAX_INTERVAL_DAYS = 14;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function normalizeScore(score: SelfScore): NormalizedScore {
  switch (score) {
    case 'cross':
    case 'madamada':
      return 'madamada';
    case 'triangle':
    case 'nantonaku':
      return 'nantonaku';
    case 'circle':
    case 'oboeta':
      return 'oboeta';
    case 'daijobu':
      return 'daijobu';
  }
}

@Injectable({ providedIn: 'root' })
export class SrsService {
  /**
   * 自己採点結果・実経過時間・単語別定着度（easeFactor / intervalDays / lapseCount）に基づき、
   * 次回の WordProgress を計算する（純粋関数・既存データ後方互換）。
   * - madamada (まだまだ): streak=0、+1分後（セッション内3問後に再出題）。逆戻り時は lapseCount+1・ease 低下
   * - nantonaku (なんとなく): streak=0。通常は+1日後、覚えた状態からの逆戻り時は lapseCount+1 で+12時間後に重点追跡
   * - oboeta (覚えた): 実経過時間を考慮しつつ 1回目:+2日後（逆戻り復帰時は+1日）、2回目:round(基準×ease)日後（標準5日・上限14日）、3回目でアーカイブ
   * - daijobu (もう大丈夫): streak=3、即座にアーカイブ（今後出題しない）
   */
  calculateNextProgress(
    word: VocabWord,
    mode: StudyMode,
    current: WordProgress | null,
    score: SelfScore,
    now: number = Date.now(),
  ): WordProgress {
    const norm = normalizeScore(score);
    const prevStreak = current?.streak ?? 0;
    const prevAttempts = current?.totalAttempts ?? 0;
    const prevCorrect = current?.correctCount ?? 0;
    const prevEase = clamp(
      current?.easeFactor ?? DEFAULT_EASE_FACTOR,
      MIN_EASE_FACTOR,
      MAX_EASE_FACTOR,
    );
    const prevIntervalDays =
      current?.intervalDays ??
      (prevStreak === 1 ? 2 : prevStreak >= 2 ? 5 : 0);
    const prevLapses = current?.lapseCount ?? 0;
    const wasRemembered = prevStreak >= 1 || current?.status === 'archived';
    const actualElapsedDays =
      current?.lastTestedAt && now > current.lastTestedAt
        ? (now - current.lastTestedAt) / ONE_DAY_MS
        : 0;

    let nextStreak = 0;
    let status: 'learning' | 'archived' = 'learning';
    let nextReviewAt: number | null = null;
    let archivedAt: number | null = null;
    let isCorrect = false;
    let intervalDays = 0;
    let easeFactor = prevEase;
    let lapseCount = prevLapses;

    if (norm === 'daijobu') {
      nextStreak = 3;
      status = 'archived';
      nextReviewAt = null;
      archivedAt = now;
      isCorrect = true;
      intervalDays = Math.max(prevIntervalDays, MAX_INTERVAL_DAYS);
    } else if (norm === 'oboeta') {
      isCorrect = true;
      nextStreak = prevStreak + 1;
      easeFactor = Number(
        clamp(
          prevEase + (prevLapses > 0 ? 0.1 : 0.05),
          MIN_EASE_FACTOR,
          MAX_EASE_FACTOR,
        ).toFixed(2),
      );

      if (nextStreak >= 3) {
        status = 'archived';
        nextReviewAt = null;
        archivedAt = now;
        const effectiveBase = Math.max(prevIntervalDays || 2, actualElapsedDays);
        intervalDays = clamp(
          Math.round(effectiveBase * prevEase),
          5,
          MAX_INTERVAL_DAYS,
        );
      } else if (nextStreak === 1) {
        let baseDays = prevLapses > 0 ? 1 : 2;
        if (actualElapsedDays >= 2) {
          baseDays = Math.max(baseDays, Math.round(actualElapsedDays * 1.2));
        }
        intervalDays = clamp(baseDays, 1, MAX_INTERVAL_DAYS);
        nextReviewAt = now + intervalDays * ONE_DAY_MS;
      } else {
        // nextStreak === 2
        const effectiveBase = Math.max(prevIntervalDays || 2, actualElapsedDays);
        intervalDays = clamp(
          Math.round(effectiveBase * prevEase),
          3,
          MAX_INTERVAL_DAYS,
        );
        nextReviewAt = now + intervalDays * ONE_DAY_MS;
      }
    } else if (norm === 'nantonaku') {
      nextStreak = 0;
      status = 'learning';
      if (wasRemembered) {
        // 「覚えた」状態からの逆戻り（Lapse）は重点追跡対象に昇格
        lapseCount = prevLapses + 1;
        easeFactor = Number(
          clamp(prevEase - 0.25, MIN_EASE_FACTOR, MAX_EASE_FACTOR).toFixed(2),
        );
        intervalDays = 0.5;
        nextReviewAt = now + 12 * ONE_HOUR_MS;
      } else {
        easeFactor = Number(
          clamp(prevEase - 0.1, MIN_EASE_FACTOR, MAX_EASE_FACTOR).toFixed(2),
        );
        intervalDays = 1;
        nextReviewAt = now + 1 * ONE_DAY_MS;
      }
    } else {
      // madamada
      nextStreak = 0;
      status = 'learning';
      if (wasRemembered) {
        lapseCount = prevLapses + 1;
        easeFactor = Number(
          clamp(prevEase - 0.35, MIN_EASE_FACTOR, MAX_EASE_FACTOR).toFixed(2),
        );
      } else {
        easeFactor = Number(
          clamp(prevEase - 0.15, MIN_EASE_FACTOR, MAX_EASE_FACTOR).toFixed(2),
        );
      }
      intervalDays = 0;
      nextReviewAt = now + 1 * ONE_MINUTE_MS;
    }

    return {
      wordId: word.id,
      mode,
      level: word.level,
      status,
      streak: nextStreak,
      totalAttempts: prevAttempts + 1,
      correctCount: prevCorrect + (isCorrect ? 1 : 0),
      lastResult: norm,
      lastTestedAt: now,
      nextReviewAt,
      archivedAt,
      intervalDays,
      easeFactor,
      lapseCount,
    };
  }

  /**
   * 採点ボタンの下に表示する次回間隔ラベルを動的計算する
   */
  formatNextIntervalLabel(
    word: VocabWord,
    mode: StudyMode,
    current: WordProgress | null,
    score: SelfScore,
    now: number = Date.now(),
  ): string {
    const norm = normalizeScore(score);
    if (norm === 'madamada') return 'もう1回';
    if (norm === 'daijobu') return '今後除外';

    const next = this.calculateNextProgress(word, mode, current, norm, now);
    if (next.status === 'archived') return '習得済';
    const days = next.intervalDays ?? 1;
    if (days < 1) {
      const hours = Math.max(1, Math.round(days * 24));
      return `${hours}時間後`;
    }
    return `${Math.round(days)}日後`;
  }

  /**
   * セッションに出題するカードリスト（最大 sessionSize 問）を構築する。
   * - 復習が大量に溜まっても新規語が枯渇しないよう、復習上限（15問中 最大10問）と新規確保枠（最低5問）を設ける。
   * - 復習枠内では「逆戻り（lapseCount > 0）」→「まだまだ／なんとなく」→「通常の覚えた」の順に優先する。
   * - 復習カードと新規カードをバランスよく織り交ぜて（インターリーブ）出題する。
   */
  buildSessionQueue(
    words: VocabWord[],
    progressMap: ReadonlyMap<string, WordProgress>,
    sessionSize: number = DEFAULT_SESSION_SIZE,
    now: number = Date.now(),
    includeAheadOfSchedule: boolean = false,
  ): SessionCard[] {
    const dueCards: SessionCard[] = [];
    const newCards: SessionCard[] = [];
    const aheadCards: SessionCard[] = [];

    for (const word of words) {
      const prog = progressMap.get(word.id) ?? null;
      if (!prog) {
        newCards.push({ word, progress: null });
      } else if (prog.status === 'archived') {
        continue;
      } else if (prog.nextReviewAt === null || prog.nextReviewAt <= now) {
        dueCards.push({ word, progress: prog });
      } else {
        aheadCards.push({ word, progress: prog });
      }
    }

    dueCards.sort((a, b) => {
      const pa = this.reviewPriority(a.progress);
      const pb = this.reviewPriority(b.progress);
      if (pa !== pb) return pa - pb;

      const la = a.progress?.lapseCount ?? 0;
      const lb = b.progress?.lapseCount ?? 0;
      if (la !== lb) return lb - la;

      return (a.progress?.nextReviewAt ?? 0) - (b.progress?.nextReviewAt ?? 0);
    });
    this.shuffleInPlace(newCards);

    const maxReviewCap = Math.min(MAX_REVIEW_PER_SESSION, sessionSize);
    const reservedNewQuota = Math.min(
      newCards.length,
      Math.max(0, sessionSize - maxReviewCap),
    );
    const reviewCount = Math.min(dueCards.length, sessionSize - reservedNewQuota);
    const selectedReviews = dueCards.slice(0, reviewCount);

    const newCount = Math.min(
      newCards.length,
      sessionSize - selectedReviews.length,
    );
    const selectedNew = newCards.slice(0, newCount);

    const selected = this.interleaveCards(selectedReviews, selectedNew);

    if (includeAheadOfSchedule && selected.length < sessionSize) {
      aheadCards.sort(
        (a, b) => (a.progress?.nextReviewAt ?? 0) - (b.progress?.nextReviewAt ?? 0),
      );
      for (const card of aheadCards) {
        if (selected.length >= sessionSize) break;
        selected.push(card);
      }
    }

    return selected;
  }

  private reviewPriority(progress: WordProgress | null): number {
    if (!progress) return 3;
    if ((progress.lapseCount ?? 0) > 0) return 0; // 逆戻り要注意語を最優先
    const norm = normalizeScore(progress.lastResult);
    if (norm === 'madamada' || norm === 'nantonaku') return 1;
    return 2;
  }

  private interleaveCards(
    reviews: SessionCard[],
    newCards: SessionCard[],
  ): SessionCard[] {
    if (reviews.length === 0) return [...newCards];
    if (newCards.length === 0) return [...reviews];

    const result: SessionCard[] = [];
    const total = reviews.length + newCards.length;
    let rIdx = 0;
    let nIdx = 0;

    for (let i = 0; i < total; i++) {
      const targetNewSoFar = Math.floor(((i + 1) * newCards.length) / total);
      if (nIdx < targetNewSoFar && nIdx < newCards.length) {
        result.push(newCards[nIdx++]);
      } else if (rIdx < reviews.length) {
        result.push(reviews[rIdx++]);
      } else if (nIdx < newCards.length) {
        result.push(newCards[nIdx++]);
      }
    }
    return result;
  }

  /**
   * 指定された級・モードの統計サマリー（4状態の絶対数含む）を計算する
   */
  computeLevelCounts(
    words: VocabWord[],
    progressMap: ReadonlyMap<string, WordProgress>,
    level: HskLevel,
    now: number = Date.now(),
  ): LevelSummary {
    let archived = 0;
    let learning = 0;
    let dueNow = 0;
    let unseen = 0;
    let madamada = 0;
    let nantonaku = 0;
    let oboeta = 0;

    for (const word of words) {
      const prog = progressMap.get(word.id);
      if (!prog) {
        unseen++;
      } else if (prog.status === 'archived') {
        archived++;
      } else {
        learning++;
        if (prog.nextReviewAt === null || prog.nextReviewAt <= now) {
          dueNow++;
        }
        const norm = normalizeScore(prog.lastResult);
        if (norm === 'madamada') madamada++;
        else if (norm === 'nantonaku') nantonaku++;
        else if (norm === 'oboeta') oboeta++;
      }
    }

    return {
      level,
      total: words.length,
      archived,
      learning,
      dueNow,
      unseen,
      madamada,
      nantonaku,
      oboeta,
    };
  }

  /**
   * progressMap 単体から日次スナップショット用の4状態絶対数を集計する
   */
  computeStatusBreakdown(progressMap: ReadonlyMap<string, WordProgress>): {
    madamada: number;
    nantonaku: number;
    oboeta: number;
    daijobu: number;
  } {
    let madamada = 0;
    let nantonaku = 0;
    let oboeta = 0;
    let daijobu = 0;

    for (const prog of progressMap.values()) {
      if (prog.status === 'archived') {
        daijobu++;
      } else {
        const norm = normalizeScore(prog.lastResult);
        if (norm === 'madamada') madamada++;
        else if (norm === 'nantonaku') nantonaku++;
        else if (norm === 'oboeta') oboeta++;
      }
    }

    return { madamada, nantonaku, oboeta, daijobu };
  }

  private shuffleInPlace<T>(arr: T[]): void {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
  }
}
