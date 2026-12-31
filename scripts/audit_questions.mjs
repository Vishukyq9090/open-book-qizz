#!/usr/bin/env node
/**
 * Optional Local CLI Question Bank Auditor (Zero-Deletion!)
 * NOTE: GitHub Actions workflows have been removed; live 24x7 self-healing
 *       fact-verification + web-grounded repair now runs automatically in src/verifier.ts on Northflank.
 * ---------------------------------------------------------
 * Never deletes rows. Only updates:
 *   - status = 'verified'     (passed strict fact/math/grammar check)
 *   - status = 'needs_review' (flagged with review_note, excluded from live bot & PDFs)
 *
 * Usage:
 *   DATABASE_URL="postgres://..." GROQ_API_KEY="gsk_..." \
 *     node scripts/audit_questions.mjs --limit=100 --batch=10 --dry-run
 *
 * Flags:
 *   --limit=N         Total rows to inspect this run (default: 50)
 *   --batch=N         Questions per LLM call (default: 10, max: 15)
 *   --subject=NAME    Filter by single subject (e.g., POLITY, PHYSICS)
 *   --delay=MS        Pause between API calls (default: 1500)
 *   --dry-run         Log verdicts without writing to DB
 */

import pg from 'pg';

const { Pool } = pg;

const args = Object.fromEntries(
  process.argv.slice(2).map((arg) => {
    const clean = arg.replace(/^--/, '');
    const idx = clean.indexOf('=');
    return idx === -1 ? [clean, 'true'] : [clean.slice(0, idx), clean.slice(idx + 1)];
  })
);

const DATABASE_URL = (process.env.DATABASE_URL || '').trim();
const GROQ_API_KEYS = Array.from(
  new Set(
    String(process.env.GROQ_API_KEY || '')
      .split(/[\s,|;\n]+/)
      .map((k) => k.replace(/^['"]+|['"]+$/g, '').replace(/^Bearer\s+/i, '').trim())
      .filter((k) => k.startsWith('gsk_') && k.length > 20)
  )
);
const DRY_RUN = args['dry-run'] === 'true';
const LIMIT = Math.max(1, Number(args.limit || 50));
const BATCH = Math.min(15, Math.max(1, Number(args.batch || 10)));
const SUBJECT = args.subject ? String(args.subject).trim().toUpperCase() : '';
const DELAY_MS = Math.max(250, Number(args.delay || 1500));
const PRIMARY_MODEL = (args.model || process.env.AUDIT_MODEL || 'openai/gpt-oss-120b').trim();
const MODEL_CANDIDATES = Array.from(
  new Set([PRIMARY_MODEL, 'llama-3.3-70b-versatile', 'openai/gpt-oss-20b'])
);
const exhaustedPairs = new Set();
let keyCursor = 0;

if (!DATABASE_URL) {
  console.error('Missing DATABASE_URL env var.');
  process.exit(1);
}
if (GROQ_API_KEYS.length === 0) {
  console.error('Missing valid GROQ_API_KEY env var (supports comma-separated gsk_... keys).');
  process.exit(1);
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 3
});

const AUDIT_SCHEMA = {
  type: 'object',
  properties: {
    reviews: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          valid: { type: 'boolean' },
          reason: { type: 'string' }
        },
        required: ['id', 'valid', 'reason'],
        additionalProperties: false
      }
    }
  },
  required: ['reviews'],
  additionalProperties: false
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function reviewBatch(rows) {
  const payload = rows.map((r) => ({
    id: r.id,
    subject: r.subject,
    topic: r.topic || '',
    q: r.question_text,
    A: r.option_a,
    B: r.option_b,
    C: r.option_c,
    D: r.option_d,
    ans: r.correct_option,
    exp: r.explanation || '',
    is_pyq: Boolean(r.is_pyq)
  }));

  let lastErr = null;
  const startKey = keyCursor++;
  for (let mIdx = 0; mIdx < MODEL_CANDIDATES.length; mIdx++) {
    const model = MODEL_CANDIDATES[mIdx];
    const isGptOss = model.startsWith('openai/gpt-oss');

    for (let kOffset = 0; kOffset < GROQ_API_KEYS.length; kOffset++) {
      const kIdx = (startKey + kOffset) % GROQ_API_KEYS.length;
      const gKey = GROQ_API_KEYS[kIdx];
      const pairKey = `${kIdx}:${model}`;
      if (exhaustedPairs.has(pairKey)) continue;

      const body = {
        model,
        messages: [
          {
            role: 'system',
            content:
              'You are a strict Indian competitive exam fact-checker (UPSC/UPPSC/SSC/Railway/Hindi/English/STEM). ' +
              'Mark valid=false for ANY item with: (1) wrong fact/date/article/act name, ' +
              '(2) calculation or unit mismatch between question, explanation, and ans, ' +
              '(3) grammar/blank mismatch, (4) nonsensical Hindi/Sanskrit sandhi/prefix/suffix, ' +
              '(5) ambiguous or multiple right answers, or (6) suspicious/fabricated [Year] Exam PYQ tag. ' +
              'When unsure, set valid=false and give a concise reason (<= 100 chars). ' +
              'Return JSON: {"reviews":[{"id":123,"valid":true,"reason":"ok"}]}.'
          },
          { role: 'user', content: JSON.stringify(payload) }
        ],
        temperature: 0.0,
        max_completion_tokens: isGptOss ? 3500 : 2500,
        response_format: isGptOss
          ? { type: 'json_schema', json_schema: { name: 'audit_batch', strict: true, schema: AUDIT_SCHEMA } }
          : { type: 'json_object' }
      };
      if (isGptOss) body.reasoning_effort = 'medium';

      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${gKey}`
        },
        body: JSON.stringify(body)
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        lastErr = new Error(`Groq key#${kIdx + 1} ${model} HTTP ${res.status}: ${errText.slice(0, 200)}`);
        if (res.status === 401) {
          exhaustedPairs.add(pairKey);
          console.warn(`Invalid key#${kIdx + 1} for ${model}; trying next...`);
          continue;
        }
        if (res.status === 429 && /tokens per day|requests per day|TPD|RPD/i.test(errText)) {
          exhaustedPairs.add(pairKey);
          console.warn(`Daily quota exhausted for key#${kIdx + 1} ${model}; trying next...`);
          continue;
        }
        if (res.status === 429 || res.status === 404 || res.status === 400) {
          continue;
        }
        throw lastErr;
      }

      const data = await res.json();
      const raw = String(data?.choices?.[0]?.message?.content || '')
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .replace(/```json/gi, '')
        .replace(/```/g, '')
        .trim();

      const parsed = JSON.parse(raw);
      return {
        model,
        reviews: Array.isArray(parsed?.reviews) ? parsed.reviews : []
      };
    }
  }
  throw lastErr || new Error('All audit keys/models exhausted');
}

async function main() {
  const conds = ["status = 'approved'"];
  const params = [];
  if (SUBJECT) {
    conds.push(`subject = $${params.length + 1}`);
    params.push(SUBJECT);
  }
  params.push(LIMIT);

  const { rows } = await pool.query(
    `SELECT id, subject, topic, question_text, option_a, option_b, option_c, option_d, correct_option, explanation, is_pyq
     FROM public.questions
     WHERE ${conds.join(' AND ')}
     ORDER BY id ASC
     LIMIT $${params.length}`,
    params
  );

  console.log(`Loaded ${rows.length} row(s) | models=${MODEL_CANDIDATES.join(',')} | dryRun=${DRY_RUN} | subject=${SUBJECT || 'ALL'}`);
  let verified = 0;
  let flagged = 0;

  for (let i = 0; i < rows.length; i += BATCH) {
    const slice = rows.slice(i, i + BATCH);
    try {
      const { model: usedModel, reviews } = await reviewBatch(slice);
      const byId = new Map(reviews.map((rv) => [Number(rv.id), rv]));

      for (const row of slice) {
        const rv = byId.get(Number(row.id));
        if (!rv) continue;
        const ok = rv.valid === true;
        const reason = String(rv.reason || (ok ? 'ok' : 'flagged')).slice(0, 180);

        if (ok) verified++;
        else flagged++;

        if (DRY_RUN) {
          console.log(`[DRY] id=${row.id} ${row.subject} [${usedModel}] -> ${ok ? 'VERIFIED' : 'NEEDS_REVIEW'} (${reason})`);
        } else if (ok) {
          await pool.query(
            `UPDATE public.questions
             SET status = 'verified', verified_by = $2, verified_at = NOW(), review_note = NULL
             WHERE id = $1`,
            [row.id, `groq-audit:${usedModel}`]
          );
        } else {
          await pool.query(
            `UPDATE public.questions
             SET status = 'needs_review', verified_by = $2, verified_at = NOW(), review_note = $3
             WHERE id = $1`,
            [row.id, `groq-audit:${usedModel}`, reason]
          );
        }
      }
      console.log(`Progress ${Math.min(i + BATCH, rows.length)}/${rows.length} [${usedModel}] | verified=${verified} flagged=${flagged}`);
    } catch (err) {
      console.error(`Batch ${i}-${i + slice.length} failed: ${err.message}`);
    }
    if (i + BATCH < rows.length) await sleep(DELAY_MS);
  }

  console.log(`Done. verified=${verified}, needs_review=${flagged}, dryRun=${DRY_RUN}`);
  await pool.end();
}

main().catch(async (err) => {
  console.error(err);
  await pool.end();
  process.exit(1);
});
