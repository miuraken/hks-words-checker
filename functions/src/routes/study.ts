import fs from 'node:fs';
import path from 'node:path';
import { Response, Router } from 'express';
import * as admin from 'firebase-admin';
import { AuthenticatedRequest, createOAuthMiddleware } from '../oauth';
import { TierRateLimiter } from '../rate-limit';

export type StudyMode = 'tone' | 'audio';
export type HskLevel = 1 | 2 | 3 | 4 | 5 | 6;
export type NormalizedScore = 'madamada' | 'nantonaku' | 'oboeta' | 'daijobu';

export interface VocabWord {
  id: string;
  level: HskLevel;
  number: number;
  hanzi: string;
  pinyin: string;
  meaning: string;
  toneHints?: Array<{
    char: string;
    jpChar?: string;
    reading: string;
    rule: string;
    tone: 1 | 2 | 3 | 4;
    text: string;
  }>;
}

export interface WordProgress {
  wordId: string;
  mode: StudyMode;
  level: HskLevel;
  status: 'learning' | 'archived';
  streak: number;
  totalAttempts: number;
  correctCount: number;
  lastResult: string;
  lastTestedAt: number;
  nextReviewAt: number | null;
  archivedAt: number | null;
}

const LEVELS: HskLevel[] = [1, 2, 3, 4, 5, 6];
const VALID_MODES = new Set<StudyMode>(['tone', 'audio']);
const VALID_STATUSES = new Set([
  'learning',
  'due',
  'archived',
  'bookmarked',
  'unseen',
  'all',
]);
const VALID_RESULTS = new Set<NormalizedScore>([
  'madamada',
  'nantonaku',
  'oboeta',
  'daijobu',
]);

const vocabCache = new Map<HskLevel, VocabWord[]>();

export function normalizeScore(score: string | undefined): NormalizedScore {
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
    default:
      return 'madamada';
  }
}

export function loadLevelVocab(level: HskLevel): VocabWord[] {
  const cached = vocabCache.get(level);
  if (cached) return cached;

  const dataPath = path.resolve(__dirname, '..', '..', 'data', `hsk${level}.json`);
  if (!fs.existsSync(dataPath)) {
    return [];
  }
  const parsed = JSON.parse(fs.readFileSync(dataPath, 'utf8')) as VocabWord[];
  vocabCache.set(level, parsed);
  return parsed;
}

export function parseMode(raw: unknown): StudyMode | null {
  if (raw === undefined || raw === '') return 'tone';
  if (typeof raw === 'string' && VALID_MODES.has(raw as StudyMode)) {
    return raw as StudyMode;
  }
  return null;
}

export function parseLevel(raw: unknown, allowUndefined = false): HskLevel | undefined | null {
  if (raw === undefined || raw === '') {
    return allowUndefined ? undefined : null;
  }
  const n = Number(raw);
  if (Number.isInteger(n) && n >= 1 && n <= 6) {
    return n as HskLevel;
  }
  return null;
}

export function parseIntInRange(
  raw: unknown,
  defaultVal: number,
  min: number,
  max: number,
): number | null {
  if (raw === undefined || raw === '') return defaultVal;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) return null;
  return n;
}

export function createStudyRouter(
  db: admin.firestore.Firestore,
  auth: admin.auth.Auth,
  tierRateLimiter: TierRateLimiter,
): Router {
  const router = Router();
  const requireProgressRead = createOAuthMiddleware(db, 'progress:read');
  const applyTierRateLimit = tierRateLimiter.middleware();

  // GET /api/v1/me — authenticated user metadata (no email/PII)
  router.get(
    '/api/v1/me',
    requireProgressRead,
    applyTierRateLimit,
    async (req: AuthenticatedRequest, res: Response) => {
      const ctx = req.oauthAuth!;
      let displayName: string | null = null;
      try {
        const userRecord = await auth.getUser(ctx.uid);
        displayName = userRecord.displayName ?? null;
      } catch {
        displayName = null;
      }
      res.set('Cache-Control', 'no-store').json({
        uid: ctx.uid,
        displayName,
        scopes: ctx.scopes,
        tier: ctx.tier ?? 'standard',
      });
    },
  );

  // GET /api/v1/summary?mode=tone|audio
  router.get(
    '/api/v1/summary',
    requireProgressRead,
    applyTierRateLimit,
    async (req: AuthenticatedRequest, res: Response) => {
      const mode = parseMode(req.query['mode']);
      if (!mode) {
        res.status(400).json({
          error: 'invalid_request',
          error_description: 'mode must be "tone" or "audio"',
        });
        return;
      }

      const uid = req.oauthAuth!.uid;
      const now = Date.now();

      try {
        const [progSnap, bookmarkSnaps] = await Promise.all([
          db
            .collection('users')
            .doc(uid)
            .collection('progress')
            .where('mode', '==', mode)
            .get(),
          Promise.all(
            LEVELS.map((lv) =>
              db
                .collection('users')
                .doc(uid)
                .collection('bookmarks')
                .doc(`${mode}_${lv}`)
                .get(),
            ),
          ),
        ]);

        const progressByLevel = new Map<HskLevel, Map<string, WordProgress>>();
        for (const lv of LEVELS) progressByLevel.set(lv, new Map());

        progSnap.forEach((doc) => {
          const d = doc.data() as WordProgress;
          const lvMap = progressByLevel.get(d.level);
          if (lvMap) lvMap.set(d.wordId, d);
        });

        const levels = LEVELS.map((level, idx) => {
          const words = loadLevelVocab(level);
          const progMap = progressByLevel.get(level)!;
          const bmSnap = bookmarkSnaps[idx];
          const bmCount = bmSnap.exists
            ? ((bmSnap.data() as { wordIds?: string[] }).wordIds?.length ?? 0)
            : 0;

          let archived = 0;
          let learning = 0;
          let dueNow = 0;
          let unseen = 0;
          let madamada = 0;
          let nantonaku = 0;
          let oboeta = 0;

          for (const w of words) {
            const p = progMap.get(w.id);
            if (!p) {
              unseen++;
            } else if (p.status === 'archived') {
              archived++;
            } else {
              learning++;
              if (p.nextReviewAt === null || p.nextReviewAt <= now) {
                dueNow++;
              }
              const norm = normalizeScore(p.lastResult);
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
            bookmarkCount: bmCount,
          };
        });

        res.set('Cache-Control', 'no-store').json({
          mode,
          generatedAt: new Date(now).toISOString(),
          levels,
        });
      } catch {
        res.status(500).json({ error: 'server_error' });
      }
    },
  );

  // GET /api/v1/words?mode=tone&level=1&status=learning&result=madamada&limit=50&offset=0
  router.get(
    '/api/v1/words',
    requireProgressRead,
    applyTierRateLimit,
    async (req: AuthenticatedRequest, res: Response) => {
      const mode = parseMode(req.query['mode']);
      const level = parseLevel(req.query['level'], true);
      const rawStatus =
        req.query['status'] === undefined || req.query['status'] === ''
          ? 'learning'
          : String(req.query['status']);
      const rawResult =
        req.query['result'] === undefined || req.query['result'] === ''
          ? undefined
          : String(req.query['result']);
      const limit = parseIntInRange(req.query['limit'], 50, 1, 100);
      const offset = parseIntInRange(req.query['offset'], 0, 0, 5000);

      if (
        !mode ||
        level === null ||
        !VALID_STATUSES.has(rawStatus) ||
        (rawResult !== undefined &&
          !VALID_RESULTS.has(rawResult as NormalizedScore)) ||
        limit === null ||
        offset === null
      ) {
        res.status(400).json({
          error: 'invalid_request',
          error_description: 'Invalid query parameter(s)',
        });
        return;
      }

      const uid = req.oauthAuth!.uid;
      const now = Date.now();
      const targetLevels: HskLevel[] = level !== undefined ? [level] : LEVELS;

      try {
        let progQuery: admin.firestore.Query = db
          .collection('users')
          .doc(uid)
          .collection('progress')
          .where('mode', '==', mode);
        if (level !== undefined) {
          progQuery = progQuery.where('level', '==', level);
        }

        const [progSnap, bmSnaps] = await Promise.all([
          progQuery.get(),
          Promise.all(
            targetLevels.map((lv) =>
              db
                .collection('users')
                .doc(uid)
                .collection('bookmarks')
                .doc(`${mode}_${lv}`)
                .get(),
            ),
          ),
        ]);

        const progMap = new Map<string, WordProgress>();
        progSnap.forEach((doc) => {
          const d = doc.data() as WordProgress;
          progMap.set(d.wordId, d);
        });

        const bookmarkedSet = new Set<string>();
        bmSnaps.forEach((snap) => {
          if (snap.exists) {
            const ids = (snap.data() as { wordIds?: string[] }).wordIds ?? [];
            for (const id of ids) bookmarkedSet.add(id);
          }
        });

        const matched: Array<{
          wordId: string;
          level: HskLevel;
          hanzi: string;
          pinyin: string;
          meaning: string;
          bookmarked: boolean;
          status: 'unseen' | 'learning' | 'archived';
          isDue: boolean;
          lastResult: NormalizedScore | null;
          streak: number;
          totalAttempts: number;
          correctCount: number;
          lastTestedAt: string | null;
          nextReviewAt: string | null;
          toneHints?: string[];
        }> = [];

        for (const lv of targetLevels) {
          const words = loadLevelVocab(lv);
          for (const w of words) {
            const p = progMap.get(w.id) ?? null;
            const bookmarked = bookmarkedSet.has(w.id);
            const wordStatus: 'unseen' | 'learning' | 'archived' = p
              ? p.status
              : 'unseen';
            const isDue =
              p !== null &&
              p.status === 'learning' &&
              (p.nextReviewAt === null || p.nextReviewAt <= now);
            const normResult = p ? normalizeScore(p.lastResult) : null;

            if (rawStatus === 'learning' && wordStatus !== 'learning') continue;
            if (rawStatus === 'due' && !isDue) continue;
            if (rawStatus === 'archived' && wordStatus !== 'archived') continue;
            if (rawStatus === 'bookmarked' && !bookmarked) continue;
            if (rawStatus === 'unseen' && wordStatus !== 'unseen') continue;
            if (rawResult !== undefined && normResult !== rawResult) continue;

            matched.push({
              wordId: w.id,
              level: w.level,
              hanzi: w.hanzi,
              pinyin: w.pinyin,
              meaning: w.meaning,
              bookmarked,
              status: wordStatus,
              isDue,
              lastResult: normResult,
              streak: p?.streak ?? 0,
              totalAttempts: p?.totalAttempts ?? 0,
              correctCount: p?.correctCount ?? 0,
              lastTestedAt: p?.lastTestedAt
                ? new Date(p.lastTestedAt).toISOString()
                : null,
              nextReviewAt: p?.nextReviewAt
                ? new Date(p.nextReviewAt).toISOString()
                : null,
              ...(w.toneHints?.length
                ? { toneHints: w.toneHints.map((h) => h.text) }
                : {}),
            });
          }
        }

        // Prioritize due words & weaker scores first for AI study coaching
        const resultWeight: Record<string, number> = {
          madamada: 0,
          nantonaku: 1,
          oboeta: 2,
          daijobu: 3,
        };
        matched.sort((a, b) => {
          if (a.isDue !== b.isDue) return a.isDue ? -1 : 1;
          const wa = a.lastResult ? (resultWeight[a.lastResult] ?? 4) : 5;
          const wb = b.lastResult ? (resultWeight[b.lastResult] ?? 4) : 5;
          if (wa !== wb) return wa - wb;
          return a.level - b.level;
        });

        const page = matched.slice(offset, offset + limit);

        res.set('Cache-Control', 'no-store').json({
          mode,
          level: level ?? 'all',
          status: rawStatus,
          ...(rawResult ? { result: rawResult } : {}),
          totalMatched: matched.length,
          limit,
          offset,
          items: page,
        });
      } catch {
        res.status(500).json({ error: 'server_error' });
      }
    },
  );

  // GET /api/v1/stats/daily?mode=tone&level=1&days=30
  router.get(
    '/api/v1/stats/daily',
    requireProgressRead,
    applyTierRateLimit,
    async (req: AuthenticatedRequest, res: Response) => {
      const mode = parseMode(req.query['mode']);
      const level = parseLevel(req.query['level'], false);
      const daysLimit = parseIntInRange(req.query['days'], 30, 1, 365);

      if (!mode || !level || daysLimit === null) {
        res.status(400).json({
          error: 'invalid_request',
          error_description: 'mode (tone|audio) and level (1-6) are required',
        });
        return;
      }

      const uid = req.oauthAuth!.uid;

      try {
        const snap = await db
          .collection('users')
          .doc(uid)
          .collection('dailyStats')
          .doc(`${mode}_${level}`)
          .get();

        const rawDays = snap.exists
          ? ((
              snap.data() as {
                days?: Record<
                  string,
                  {
                    madamada?: number;
                    nantonaku?: number;
                    oboeta?: number;
                    daijobu?: number;
                  }
                >;
              }
            ).days ?? {})
          : {};

        const sorted = Object.entries(rawDays)
          .sort(([a], [b]) => a.localeCompare(b))
          .slice(-daysLimit)
          .map(([date, val]) => ({
            date,
            madamada: val.madamada ?? 0,
            nantonaku: val.nantonaku ?? 0,
            oboeta: val.oboeta ?? 0,
            daijobu: val.daijobu ?? 0,
          }));

        res.set('Cache-Control', 'no-store').json({
          mode,
          level,
          days: sorted,
        });
      } catch {
        res.status(500).json({ error: 'server_error' });
      }
    },
  );

  return router;
}
