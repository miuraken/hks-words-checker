import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_EASE_FACTOR,
  SrsService,
} from './srs.service';
import { VocabWord, WordProgress } from '../models/vocab.model';

const ONE_HOUR_MS = 60 * 60 * 1000;
const ONE_DAY_MS = 24 * ONE_HOUR_MS;

describe('SrsService', () => {
  let service: SrsService;
  const sampleWord: VocabWord = {
    id: 'hsk1_1',
    level: 1,
    number: 1,
    hanzi: '爱',
    pinyin: 'ài',
    meaning: '愛する',
  };

  beforeEach(() => {
    service = new SrsService();
  });

  it('uses elongated intervals (2d -> 5d -> archived) for 3 consecutive oboeta answers', () => {
    const t0 = 1_700_000_000_000;
    const p1 = service.calculateNextProgress(sampleWord, 'tone', null, 'oboeta', t0);
    expect(p1.streak).toBe(1);
    expect(p1.status).toBe('learning');
    expect(p1.intervalDays).toBe(2);
    expect(p1.nextReviewAt).toBe(t0 + 2 * ONE_DAY_MS);

    const t1 = t0 + 2 * ONE_DAY_MS;
    const p2 = service.calculateNextProgress(sampleWord, 'tone', p1, 'oboeta', t1);
    expect(p2.streak).toBe(2);
    expect(p2.status).toBe('learning');
    expect(p2.intervalDays).toBe(5);
    expect(p2.nextReviewAt).toBe(t1 + 5 * ONE_DAY_MS);

    const t2 = t1 + 5 * ONE_DAY_MS;
    const p3 = service.calculateNextProgress(sampleWord, 'tone', p2, 'oboeta', t2);
    expect(p3.streak).toBe(3);
    expect(p3.status).toBe('archived');
    expect(p3.nextReviewAt).toBeNull();
    expect(p3.archivedAt).toBe(t2);
  });

  it('extends interval when actual elapsed time exceeds scheduled interval', () => {
    const t0 = 1_700_000_000_000;
    const p1 = service.calculateNextProgress(sampleWord, 'tone', null, 'oboeta', t0);
    // Answered 4 days later (instead of 2 days) and still remembered
    const tLate = t0 + 4 * ONE_DAY_MS;
    const p2 = service.calculateNextProgress(sampleWord, 'tone', p1, 'oboeta', tLate);
    expect(p2.streak).toBe(2);
    expect(p2.intervalDays).toBeGreaterThanOrEqual(10);
    expect(p2.intervalDays).toBeLessThanOrEqual(14);
  });

  it('archives immediately on daijobu', () => {
    const t0 = 1_700_000_000_000;
    const p = service.calculateNextProgress(sampleWord, 'tone', null, 'daijobu', t0);
    expect(p.streak).toBe(3);
    expect(p.status).toBe('archived');
    expect(p.nextReviewAt).toBeNull();
    expect(p.archivedAt).toBe(t0);
    expect(p.lastResult).toBe('daijobu');
  });

  it('tracks lapses when regressing from oboeta to nantonaku (12h) vs normal nantonaku (24h)', () => {
    const t0 = 1_700_000_000_000;
    // Normal nantonaku on unseen word -> 24h, lapseCount 0
    const pNormal = service.calculateNextProgress(
      sampleWord,
      'audio',
      null,
      'nantonaku',
      t0,
    );
    expect(pNormal.streak).toBe(0);
    expect(pNormal.lapseCount).toBe(0);
    expect(pNormal.nextReviewAt).toBe(t0 + ONE_DAY_MS);

    // Regression from oboeta -> nantonaku -> 12h, lapseCount 1, lower easeFactor
    const p1 = service.calculateNextProgress(sampleWord, 'audio', null, 'oboeta', t0);
    const pLapse = service.calculateNextProgress(
      sampleWord,
      'audio',
      p1,
      'nantonaku',
      t0 + 5000,
    );
    expect(pLapse.streak).toBe(0);
    expect(pLapse.lapseCount).toBe(1);
    expect(pLapse.easeFactor).toBeLessThan(DEFAULT_EASE_FACTOR);
    expect(pLapse.nextReviewAt).toBe(t0 + 5000 + 12 * ONE_HOUR_MS);
  });

  it('reserves new-word slots (10 review : 5 new) and prioritizes lapsed words first', () => {
    const now = 1_700_000_000_000;
    const words: VocabWord[] = [];
    const progressMap = new Map<string, WordProgress>();

    // 14 due review words (including 2 lapsed words at the end) + 8 unseen new words
    for (let i = 1; i <= 22; i++) {
      const id = `hsk1_${i}`;
      words.push({ ...sampleWord, id, number: i });
      if (i <= 14) {
        const isLapsed = i >= 13;
        progressMap.set(id, {
          wordId: id,
          mode: 'tone',
          level: 1,
          status: 'learning',
          streak: isLapsed ? 0 : 1,
          totalAttempts: isLapsed ? 3 : 1,
          correctCount: 1,
          lastResult: isLapsed ? 'nantonaku' : 'oboeta',
          lastTestedAt: now - 3 * ONE_DAY_MS,
          nextReviewAt: now - (15 - i) * ONE_HOUR_MS,
          archivedAt: null,
          lapseCount: isLapsed ? 2 : 0,
        });
      }
    }

    const q = service.buildSessionQueue(words, progressMap, 15, now);
    expect(q.length).toBe(15);

    const newInQueue = q.filter((c) => c.progress === null);
    const reviewInQueue = q.filter((c) => c.progress !== null);
    expect(newInQueue.length).toBe(5);
    expect(reviewInQueue.length).toBe(10);

    // Lapsed words (hsk1_13, hsk1_14) must be included in the 10 reviews
    const ids = new Set(reviewInQueue.map((c) => c.word.id));
    expect(ids.has('hsk1_13')).toBe(true);
    expect(ids.has('hsk1_14')).toBe(true);
  });

  it('formats dynamic next interval labels accurately', () => {
    const t0 = 1_700_000_000_000;
    expect(service.formatNextIntervalLabel(sampleWord, 'tone', null, 'nantonaku', t0)).toBe('1日後');
    expect(service.formatNextIntervalLabel(sampleWord, 'tone', null, 'oboeta', t0)).toBe('2日後');

    const p1 = service.calculateNextProgress(sampleWord, 'tone', null, 'oboeta', t0);
    expect(service.formatNextIntervalLabel(sampleWord, 'tone', p1, 'nantonaku', t0 + 1000)).toBe('12時間後');
    expect(service.formatNextIntervalLabel(sampleWord, 'tone', p1, 'oboeta', t0 + 2 * ONE_DAY_MS)).toBe('5日後');

    const p2 = service.calculateNextProgress(sampleWord, 'tone', p1, 'oboeta', t0 + 2 * ONE_DAY_MS);
    expect(service.formatNextIntervalLabel(sampleWord, 'tone', p2, 'oboeta', t0 + 7 * ONE_DAY_MS)).toBe('習得済');
  });
});
