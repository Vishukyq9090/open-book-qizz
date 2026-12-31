import {
  cleanEnv, CORE_SUBJECTS, DIFF_TIERS, EXAM_TARGET_MAP, fetchWithTimeout,
  getTodayKey, makeQuestionHash, normalizeSubject, shuffleQuestionOptions, SYLLABUS_MAP
} from './config';
import { bumpSubjectStatCache, getCfg, getSubjectStats, logErr, pool, syncQuestionsSequence } from './db';

export const SEED_BATCH_SIZE = 10;
const GROQ_BASE_URL = 'https://api.groq.com/openai/v1';
const GROQ_PRIORITY_MODELS = ['openai/gpt-oss-120b', 'llama-3.3-70b-versatile', 'openai/gpt-oss-20b'];
const deadModels = new Set<string>(['gemma2-9b-it', 'gemma-7b-it', 'llama3-70b-8192', 'llama3-8b-8192', 'mixtral-8x7b-32768']);
const modelCooldownUntil = new Map<string, number>();

let cachedGroqModels: { list: string[]; ts: number } | null = null;
let isAutoSeeding = false;
let autoSeedStartedAt = 0;
let seedCursor = 0;
let modelRotationCursor = 0;

export let lastSeedReport = 'Seeder Ready (paused by default; env-only keys)';
export let todaySeededCount = 0;
let todaySeedDayKey = '';

export const resetSeederCooldowns = () => {
  modelCooldownUntil.clear();
  cachedGroqModels = null;
};

export const pruneSeederCooldowns = () => {
  const now = Date.now();
  for (const [k, ts] of modelCooldownUntil.entries()) {
    if (now > ts) modelCooldownUntil.delete(k);
  }
};

// Security: read Groq keys ONLY from environment variable GROQ_API_KEY (comma-separated for multi-key)
export const collectGroqKeys = (): string[] => {
  const rawTokens = String(process.env.GROQ_API_KEY || '')
    .split(/[\s,|;\n]+/)
    .map((k) => cleanEnv(k).replace(/^Bearer\s+/i, ''))
    .filter((k) => k.startsWith('gsk_') && k.length > 20);
  return Array.from(new Set(rawTokens));
};

const MCQ_JSON_SCHEMA = {
  type: 'object',
  properties: {
    questions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          question_text: { type: 'string' },
          option_a: { type: 'string' },
          option_b: { type: 'string' },
          option_c: { type: 'string' },
          option_d: { type: 'string' },
          correct_option: { type: 'string', enum: ['A', 'B', 'C', 'D'] },
          explanation: { type: 'string' },
          difficulty: { type: 'string', enum: ['Easy', 'Medium', 'Hard', 'Ultra Hard', 'Max Hard'] },
          is_pyq: { type: 'boolean' }
        },
        required: ['question_text', 'option_a', 'option_b', 'option_c', 'option_d', 'correct_option', 'explanation', 'difficulty', 'is_pyq'],
        additionalProperties: false
      }
    }
  },
  required: ['questions'],
  additionalProperties: false
};

const VERIFY_JSON_SCHEMA = {
  type: 'object',
  properties: {
    reviews: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          index: { type: 'integer' },
          valid: { type: 'boolean' }
        },
        required: ['index', 'valid'],
        additionalProperties: false
      }
    }
  },
  required: ['reviews'],
  additionalProperties: false
};

const getActiveGroqModels = async (gKey: string): Promise<string[]> => {
  if (cachedGroqModels && Date.now() - cachedGroqModels.ts < 1800000) {
    return cachedGroqModels.list.filter((m) => !deadModels.has(m));
  }
  const fallback = GROQ_PRIORITY_MODELS.filter((m) => !deadModels.has(m));
  try {
    const r = await fetchWithTimeout(`${GROQ_BASE_URL}/models`, {
      headers: { Authorization: `Bearer ${gKey}` }
    }, 10000);
    if (r.ok) {
      const d: any = await r.json();
      if (d && Array.isArray(d.data)) {
        const available = new Set<string>(d.data.map((m: any) => String(m.id || '')));
        const prioritized = GROQ_PRIORITY_MODELS.filter((m) => available.has(m) && !deadModels.has(m));
        if (prioritized.length > 0) {
          cachedGroqModels = { list: prioritized, ts: Date.now() };
          return prioritized;
        }
      }
    }
  } catch (err) {
    logErr('getActiveGroqModels', err);
  }
  return fallback;
};

const getNextSubjectAndTopic = async (forcedSubject?: string): Promise<{ subject: string; topic: string }> => {
  const normForced = forcedSubject ? normalizeSubject(forcedSubject) : '';
  let subject = normForced && SYLLABUS_MAP[normForced] ? normForced : '';

  if (!subject) {
    const { map: countMap } = await getSubjectStats();
    let minSub = '';
    let minVal = Number.MAX_SAFE_INTEGER;
    for (const s of CORE_SUBJECTS) {
      const c = countMap[s] || 0;
      if (c < minVal) { minVal = c; minSub = s; }
    }
    subject = minSub || CORE_SUBJECTS[seedCursor % CORE_SUBJECTS.length];
  }
  seedCursor++;

  const topics = SYLLABUS_MAP[subject] || ['संपूर्ण पाठ्यक्रम एवं महत्वपूर्ण प्रश्न'];
  const progRes = await pool.query('SELECT topic_index, cycles_completed FROM syllabus_progress WHERE subject=$1', [subject]).catch(() => ({ rows: [] }));
  let tIdx = Number(progRes.rows[0]?.topic_index || 0);
  let cycles = Number(progRes.rows[0]?.cycles_completed || 0);
  if (tIdx >= topics.length) { tIdx = 0; cycles++; }
  const topic = topics[tIdx];
  const nextIdx = (tIdx + 1) % topics.length;
  const nextCycles = tIdx + 1 >= topics.length ? cycles + 1 : cycles;

  await pool.query(
    'INSERT INTO syllabus_progress (subject, topic_index, cycles_completed) VALUES ($1, $2, $3) ON CONFLICT (subject) DO UPDATE SET topic_index = $2, cycles_completed = $3',
    [subject, nextIdx, nextCycles]
  ).catch((err) => logErr('syllabusProgress', err));

  return { subject, topic };
};

const parseAIQuestionsJson = (raw: string): any[] => {
  const cleaned = String(raw || '').replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/```json/gi, '').replace(/```/g, '').trim();
  try {
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed)) return parsed;
    if (Array.isArray(parsed?.questions)) return parsed.questions;
  } catch {}
  return [];
};

const normalizeCorrectOption = (rawAns: any, opts: [string, string, string, string]): string => {
  const s = String(rawAns ?? '').trim();
  if (!s) return '';
  const upper = s.toUpperCase();
  if (['A', 'B', 'C', 'D'].includes(upper)) return upper;
  const m = upper.match(/^[(\[]?([ABCD])[)\].:\s]/);
  if (m) return m[1];
  const idx = opts.findIndex((o) => o.toLowerCase() === s.toLowerCase());
  return idx !== -1 ? ['A', 'B', 'C', 'D'][idx] : '';
};

const verifyQuestionsWithAI = async (
  gKey: string,
  model: string,
  subject: string,
  topic: string,
  candidates: any[]
): Promise<{ ok: boolean; validIndices: Set<number> }> => {
  const validIndices = new Set<number>();
  if (candidates.length === 0) return { ok: true, validIndices };

  const compact = candidates.map((q, index) => ({
    index, q: q.qText, A: q.optA, B: q.optB, C: q.optC, D: q.optD, ans: q.cOpt, exp: q.exp
  }));
  const isGptOss = model.startsWith('openai/gpt-oss');

  try {
    const body: Record<string, any> = {
      model,
      messages: [
        {
          role: 'system',
          content:
            'You are a strict Indian competitive exam fact-checker. Reject any MCQ with wrong facts/dates/articles, ' +
            'math/unit mismatch between explanation and answer, grammar mismatch, nonsensical Hindi morphology, ' +
            'ambiguous answers, or fabricated [Year] exam tags. Return strictly JSON: {"reviews":[{"index":0,"valid":true}]}.'
        },
        { role: 'user', content: `Subject: ${subject} | Topic: ${topic}\n${JSON.stringify(compact)}` }
      ],
      temperature: 0.0,
      max_completion_tokens: isGptOss ? 3000 : 2000,
      response_format: isGptOss
        ? { type: 'json_schema', json_schema: { name: 'mcq_verify', strict: true, schema: VERIFY_JSON_SCHEMA } }
        : { type: 'json_object' }
    };
    if (isGptOss) body.reasoning_effort = 'medium';

    const r = await fetchWithTimeout(`${GROQ_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${gKey}` },
      body: JSON.stringify(body)
    }, 30000);

    if (!r.ok) return { ok: false, validIndices };
    const data: any = await r.json().catch(() => ({}));
    const raw = String(data?.choices?.[0]?.message?.content || '').replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/```json/gi, '').replace(/```/g, '').trim();
    const parsed = JSON.parse(raw);
    for (const rv of Array.isArray(parsed?.reviews) ? parsed.reviews : []) {
      if (rv && Number.isInteger(rv.index) && rv.valid === true) validIndices.add(rv.index);
    }
    return { ok: true, validIndices };
  } catch (err) {
    logErr('verifyQuestionsWithAI', err);
    return { ok: false, validIndices };
  }
};

export const generateQuestionsBatch = async (
  forcedSub?: string,
  manualTrigger: boolean = false,
  keyOffset: number = 0
): Promise<{ ok: boolean; count: number; sub: string; topic: string; provider: string; error?: string; allRateLimited?: boolean }> => {
  const isBackground = !forcedSub && !manualTrigger;
  if (isBackground) {
    if (isAutoSeeding && Date.now() - autoSeedStartedAt > 90000) isAutoSeeding = false;
    if (isAutoSeeding) return { ok: false, count: 0, sub: 'BUSY', topic: '', provider: 'NONE' };
    if ((await getCfg('factory_on')) !== 'true') return { ok: false, count: 0, sub: 'PAUSED', topic: '', provider: 'NONE' };
    isAutoSeeding = true;
    autoSeedStartedAt = Date.now();
  }

  try {
    const groqKeys = collectGroqKeys();
    if (groqKeys.length === 0) {
      lastSeedReport = 'GROQ_API_KEY env variable missing';
      return { ok: false, count: 0, sub: 'NO_KEY', topic: '', provider: 'NONE', error: lastSeedReport };
    }

    const { subject, topic } = await getNextSubjectAndTopic(forcedSub);
    const examTarget = EXAM_TARGET_MAP[subject] || 'UPSC, UPPSC, SSC, Railway';
    const langInstruction = subject === 'ENGLISH'
      ? 'Language: Standard Competitive Exam English only.'
      : 'Language: Pure, clear Hindi (Devanagari script). Keep technical terms in English brackets only if helpful.';
    const systemPrompt =
      'You are an expert Indian Competitive Exam Question Setter. ' +
      `Respond strictly with JSON {"questions":[...]} containing ${SEED_BATCH_SIZE} unique MCQ objects.`;
    const userPrompt = [
      `Generate ${SEED_BATCH_SIZE} fresh, unique, factually accurate MCQs for ${examTarget}.`,
      `Subject: ${subject} | Topic: ${topic}`,
      langInstruction,
      'Mix difficulties: 2 Easy, 3 Medium, 2 Hard, 2 Ultra Hard, 1 Max Hard.',
      'Set is_pyq to false for all generated items. Do NOT invent [Year] or exam-name tags.',
      'Double-check every calculation, unit, constitutional article, date, and grammar blank.',
      'Limits: question_text <= 200 chars, each option <= 80 chars, explanation <= 160 chars, all 4 options distinct.'
    ].join('\n');

    let rateLimitedHits = 0;
    let totalAttempts = 0;
    let lastErr = '';
    const baseCursor = modelRotationCursor + keyOffset;

    for (let kIdx = 0; kIdx < groqKeys.length; kIdx++) {
      const gKey = groqKeys[(baseCursor + kIdx) % groqKeys.length];
      const keyId = gKey.slice(-8);
      const groqModels = await getActiveGroqModels(gKey);

      for (let i = 0; i < groqModels.length; i++) {
        const mName = groqModels[(baseCursor + i) % groqModels.length];
        if (deadModels.has(mName)) continue;
        const coolKey = `${keyId}:${mName}`;
        if (Date.now() < (modelCooldownUntil.get(coolKey) || 0) && !manualTrigger) {
          rateLimitedHits++;
          continue;
        }

        totalAttempts++;
        const isGptOss = mName.startsWith('openai/gpt-oss');
        try {
          const body: Record<string, any> = {
            model: mName,
            messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }],
            temperature: 0.35,
            max_completion_tokens: isGptOss ? 6800 : 5200,
            response_format: isGptOss
              ? { type: 'json_schema', json_schema: { name: 'mcq_batch', strict: true, schema: MCQ_JSON_SCHEMA } }
              : { type: 'json_object' }
          };
          if (isGptOss) body.reasoning_effort = 'medium';

          const r = await fetchWithTimeout(`${GROQ_BASE_URL}/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${gKey}` },
            body: JSON.stringify(body)
          }, 40000);
          const retryAfterSec = Number(r.headers.get('retry-after') || 0);
          const data: any = await r.json().catch(() => ({}));

          if (!r.ok || data?.error) {
            const msg = String(data?.error?.message || `HTTP ${r.status}`);
            lastErr = `${mName}: ${msg.substring(0, 60)}`;
            if (r.status === 401) break;
            if (/decommission|not exist|model_not_found/i.test(msg)) { deadModels.add(mName); continue; }
            if (r.status === 429 || /rate limit|tokens per/i.test(msg)) {
              modelCooldownUntil.set(coolKey, Date.now() + (retryAfterSec > 0 ? Math.min(retryAfterSec * 1000, 1800000) : 480000));
              rateLimitedHits++;
              continue;
            }
            continue;
          }

          const arr = parseAIQuestionsJson(String(data?.choices?.[0]?.message?.content || ''));
          const batchSeen = new Set<string>();
          const candidates: any[] = [];
          for (const q of arr) {
            const qText = String(q?.question_text || '').replace(/\s+/g, ' ').trim().substring(0, 230);
            const optA = String(q?.option_a || '').replace(/\s+/g, ' ').trim().substring(0, 95);
            const optB = String(q?.option_b || '').replace(/\s+/g, ' ').trim().substring(0, 95);
            const optC = String(q?.option_c || '').replace(/\s+/g, ' ').trim().substring(0, 95);
            const optD = String(q?.option_d || '').replace(/\s+/g, ' ').trim().substring(0, 95);
            const exp = String(q?.explanation || '').replace(/\s+/g, ' ').trim().substring(0, 180);
            if (qText.length < 10 || !optA || !optB || !optC || !optD || exp.length < 15) continue;
            if (/^\s*\[20\d{2}\]/.test(qText)) continue;
            if (new Set([optA.toLowerCase(), optB.toLowerCase(), optC.toLowerCase(), optD.toLowerCase()]).size < 4) continue;
            const cOpt = normalizeCorrectOption(q?.correct_option, [optA, optB, optC, optD]);
            if (!['A', 'B', 'C', 'D'].includes(cOpt)) continue;
            const qHash = makeQuestionHash(qText);
            if (batchSeen.has(qHash)) continue;
            batchSeen.add(qHash);
            const diff = (DIFF_TIERS as readonly string[]).includes(q?.difficulty) ? q.difficulty : 'Medium';
            candidates.push({ qText, qHash, optA, optB, optC, optD, cOpt, exp, diff });
          }

          if (candidates.length === 0) { lastErr = `${mName}: 0 valid candidates`; continue; }

          const verifierModel = groqModels.find((m) => m !== mName && (m.includes('120b') || m.includes('70b'))) || mName;
          const check = await verifyQuestionsWithAI(gKey, verifierModel, subject, topic, candidates);
          const examType = (EXAM_TARGET_MAP[subject] || 'All Competitive Exams').substring(0, 120);
          const language = subject === 'ENGLISH' ? 'English' : 'Hindi';

          const rowsToSave: any[][] = [];
          for (let ci = 0; ci < candidates.length; ci++) {
            const item = candidates[ci];
            if (check.ok && !check.validIndices.has(ci)) continue;
            const sh = shuffleQuestionOptions({
              option_a: item.optA, option_b: item.optB, option_c: item.optC, option_d: item.optD, correct_option: item.cOpt
            });
            rowsToSave.push([
              subject, topic, examType, item.qText, item.qHash,
              sh.opts[0], sh.opts[1], sh.opts[2], sh.opts[3], sh.correctLetter,
              item.exp, item.diff, item.diff, language,
              check.ok ? 'verified' : 'pending_review',
              false,
              check.ok ? `groq-seeder:${verifierModel}` : null,
              check.ok ? new Date() : null
            ]);
          }
          if (rowsToSave.length === 0) { lastErr = `${mName}: all rejected by verifier`; continue; }

          const placeholders: string[] = [];
          const params: any[] = [];
          let p = 1;
          for (const row of rowsToSave) {
            placeholders.push(`(${Array.from({ length: 18 }, () => `$${p++}`).join(',')})`);
            params.push(...row);
          }
          const bulkSql =
            'INSERT INTO questions (subject, topic, exam_type, question_text, q_hash, option_a, option_b, option_c, option_d, correct_option, explanation, difficulty, difficulty_level, language, status, is_pyq, verified_by, verified_at) VALUES ' +
            placeholders.join(',') + ' ON CONFLICT DO NOTHING RETURNING id';
          let ins = await pool.query(bulkSql, params);
          let saved = Number(ins.rowCount || 0);
          if (saved === 0) {
            await syncQuestionsSequence();
            ins = await pool.query(bulkSql, params);
            saved = Number(ins.rowCount || 0);
          }
          if (saved > 0) {
            modelRotationCursor++;
            bumpSubjectStatCache(subject, saved, check.ok);
            const dKey = getTodayKey();
            if (todaySeedDayKey !== dKey) { todaySeedDayKey = dKey; todaySeededCount = 0; }
            todaySeededCount += saved;
            lastSeedReport = `Saved +${saved} [${subject}] (${check.ok ? 'verified' : 'pending_review'})`;
            return { ok: true, count: saved, sub: subject, topic, provider: `Groq (${mName})` };
          }
        } catch (err) {
          logErr('generateQuestionsBatch', err);
          lastErr = err instanceof Error ? err.message.substring(0, 50) : 'Error';
        }
      }
    }

    const allRateLimited = rateLimitedHits > 0 && (totalAttempts === 0 || rateLimitedHits >= totalAttempts);
    lastSeedReport = allRateLimited ? 'Groq cooldown (rate limited)' : (lastErr || 'No new Qs');
    return { ok: false, count: 0, sub: subject, topic, provider: 'GROQ_WAIT', error: lastSeedReport, allRateLimited };
  } finally {
    if (isBackground) isAutoSeeding = false;
  }
};
