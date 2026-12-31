import { CORE_SUBJECTS, DIFF_TIERS, normalizeSubject } from './config';
import { logErr, pool } from './db';

export interface FetchOptions {
  difficulty?: string;
  preferPyq?: boolean;
  languagePref?: string;
  allowedSubjects?: string[];
  verifiedOnly?: boolean;
}

export const buildTelegramPollText = (
  prefixShort: string,
  metaLine: string,
  rawQuestion: string
): string => {
  const qClean = String(rawQuestion || '').replace(/\s+/g, ' ').trim();
  const fullHeader = `${prefixShort}\n${metaLine}\n`;
  if (fullHeader.length + qClean.length <= 298) return fullHeader + qClean;
  const compactHeader = `${prefixShort}\n`;
  if (compactHeader.length + qClean.length <= 298) return compactHeader + qClean;
  return (compactHeader + qClean).substring(0, 298);
};

export const fetchQuestionsFast = async (
  chatId: number,
  subject: string,
  limit: number,
  opts: FetchOptions = {}
): Promise<any[]> => {
  const isMixed = subject.startsWith('MIXED');
  const normSub = normalizeSubject(subject);
  const langFilter = opts.languagePref && opts.languagePref !== 'ALL' ? opts.languagePref : null;

  const runRangeSeek = async (
    sub: string | null,
    diff: string | null,
    pyqFilter: boolean | null,
    excludeAsked: boolean,
    op: '>=' | '<',
    pivot: number,
    take: number,
    excludeIds: number[],
    verifiedOnly: boolean
  ): Promise<any[]> => {
    const statusCond = verifiedOnly ? "q.status = 'verified'" : "q.status IN ('approved', 'verified')";
    const conds: string[] = [statusCond, `q.rand_key ${op} $1`];
    const params: any[] = [pivot];
    let idx = 2;

    if (sub) {
      conds.push(`q.subject = $${idx++}`);
      params.push(sub);
    }
    if (diff) {
      conds.push(`q.difficulty = $${idx++}`);
      params.push(diff);
    }
    if (pyqFilter !== null) {
      conds.push(`q.is_pyq = $${idx++}`);
      params.push(pyqFilter);
    }
    if (langFilter) {
      conds.push(`q.language = $${idx++}`);
      params.push(langFilter);
    }
    if (excludeAsked) {
      conds.push(`NOT EXISTS (SELECT 1 FROM asked_history ah WHERE ah.chat_id = $${idx++} AND ah.question_id = q.id)`);
      params.push(chatId);
    }
    if (excludeIds.length > 0) {
      conds.push(`NOT (q.id = ANY($${idx++}::int[]))`);
      params.push(excludeIds);
    }

    params.push(take);
    const sql = `SELECT q.* FROM questions q WHERE ${conds.join(' AND ')} ORDER BY q.rand_key ASC LIMIT $${idx}`;
    try {
      const res = await pool.query(sql, params);
      return res.rows;
    } catch (err) {
      logErr('runRangeSeek', err);
      return [];
    }
  };

  const queryTierSlice = async (
    sub: string | null,
    diff: string | null,
    pyqFilter: boolean | null,
    excludeAsked: boolean,
    take: number,
    alreadySeen: number[]
  ): Promise<any[]> => {
    if (take <= 0) return [];
    const pivot = Math.random();
    const collected: any[] = [];

    const vFirst = await runRangeSeek(sub, diff, pyqFilter, excludeAsked, '>=', pivot, take, alreadySeen, true);
    collected.push(...vFirst);
    if (collected.length < take) {
      const vWrap = await runRangeSeek(
        sub, diff, pyqFilter, excludeAsked, '<', pivot, take - collected.length,
        [...alreadySeen, ...collected.map((q) => Number(q.id))], true
      );
      collected.push(...vWrap);
    }
    if (collected.length >= take || opts.verifiedOnly) return collected;

    const aFirst = await runRangeSeek(
      sub, diff, pyqFilter, excludeAsked, '>=', pivot, take - collected.length,
      [...alreadySeen, ...collected.map((q) => Number(q.id))], false
    );
    collected.push(...aFirst);
    if (collected.length < take) {
      const aWrap = await runRangeSeek(
        sub, diff, pyqFilter, excludeAsked, '<', pivot, take - collected.length,
        [...alreadySeen, ...collected.map((q) => Number(q.id))], false
      );
      collected.push(...aWrap);
    }
    return collected;
  };

  const queryTier = async (sub: string | null, diff: string | null, excludeAsked: boolean, take: number) => {
    if (opts.preferPyq !== undefined) {
      const pyqRows = await queryTierSlice(sub, diff, opts.preferPyq, excludeAsked, take, []);
      if (pyqRows.length >= take) return pyqRows;
      const more = await queryTierSlice(
        sub, diff, !opts.preferPyq, excludeAsked, take - pyqRows.length, pyqRows.map((q) => Number(q.id))
      );
      return [...pyqRows, ...more];
    }
    return queryTierSlice(sub, diff, null, excludeAsked, take, []);
  };

  if (isMixed) {
    const basePool = opts.allowedSubjects && opts.allowedSubjects.length > 0
      ? opts.allowedSubjects.map(normalizeSubject).filter((s) => (CORE_SUBJECTS as readonly string[]).includes(s))
      : [...CORE_SUBJECTS];
    const shuffledSubs = (basePool.length > 0 ? basePool : [...CORE_SUBJECTS]).sort(() => Math.random() - 0.5);
    const perSub = Math.max(2, Math.ceil(limit / shuffledSubs.length) + 1);
    const results = await Promise.all(shuffledSubs.map((s) => queryTier(s, opts.difficulty || null, true, perSub)));
    const combined = results.flat().sort(() => Math.random() - 0.5).slice(0, limit);
    if (combined.length < limit) {
      const fallback = await Promise.all(shuffledSubs.slice(0, 6).map((s) => queryTier(s, null, false, Math.ceil(limit / 4))));
      const seen = new Set(combined.map((q) => q.id));
      for (const q of fallback.flat()) {
        if (!seen.has(q.id)) {
          seen.add(q.id);
          combined.push(q);
          if (combined.length >= limit) break;
        }
      }
    }
    return combined;
  }

  let rows = await queryTier(normSub, opts.difficulty || null, true, limit);
  if (rows.length < limit && opts.difficulty) {
    const more = await queryTier(normSub, null, true, limit - rows.length);
    const seen = new Set(rows.map((q) => q.id));
    for (const q of more) if (!seen.has(q.id)) { seen.add(q.id); rows.push(q); }
  }
  if (rows.length < Math.min(limit, 5)) {
    const more = await queryTier(normSub, null, false, limit);
    const seen = new Set(rows.map((q) => q.id));
    for (const q of more) {
      if (!seen.has(q.id)) {
        seen.add(q.id);
        rows.push(q);
        if (rows.length >= limit) break;
      }
    }
  }
  return rows.slice(0, limit);
};

export const buildGroupTestDeck = async (
  chatId: number,
  subject: string,
  needed: number,
  opts: FetchOptions = {}
): Promise<any[]> => {
  const tierResults = await Promise.all(
    DIFF_TIERS.map((diff) => fetchQuestionsFast(chatId, subject, 10, { ...opts, difficulty: diff, preferPyq: true }))
  );
  const deck: any[] = [];
  const seen = new Set<number>();

  for (const tier of tierResults) {
    for (const q of tier) {
      if (!seen.has(q.id)) {
        seen.add(q.id);
        deck.push(q);
      }
    }
  }

  if (deck.length < needed) {
    const extra = await fetchQuestionsFast(chatId, subject, needed - deck.length + 10, opts);
    for (const q of extra) {
      if (!seen.has(q.id)) {
        seen.add(q.id);
        deck.push(q);
        if (deck.length >= needed) break;
      }
    }
  }

  if (deck.length === 0) {
    const pivot = Math.random();
    const vRes = await pool
      .query("SELECT * FROM questions WHERE status = 'verified' AND rand_key >= $1 ORDER BY rand_key ASC LIMIT $2", [pivot, needed])
      .catch(() => ({ rows: [] }));
    if (vRes.rows.length > 0) return vRes.rows;
    const anyRes = await pool
      .query("SELECT * FROM questions WHERE status IN ('approved', 'verified') AND rand_key >= $1 ORDER BY rand_key ASC LIMIT $2", [pivot, needed])
      .catch(() => ({ rows: [] }));
    if (anyRes.rows.length < needed) {
      const wrap = await pool
        .query("SELECT * FROM questions WHERE status IN ('approved', 'verified') AND rand_key < $1 ORDER BY rand_key ASC LIMIT $2", [pivot, needed - anyRes.rows.length])
        .catch(() => ({ rows: [] }));
      return [...anyRes.rows, ...wrap.rows];
    }
    return anyRes.rows;
  }

  return deck.slice(0, needed);
};
