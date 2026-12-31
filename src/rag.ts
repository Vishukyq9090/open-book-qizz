import { fetchWithTimeout, getTodayKey } from './config';
import { logErr, pool } from './db';
import { collectGroqKeys } from './groqClient';

let ragKeyCursor = 0;

const explainCache = new Map<number, { text: string; ts: number }>();
const dailyUserCount = new Map<string, number>();
const DAILY_LIMIT_PER_USER = 10;

export const pruneExplainCache = () => {
  const now = Date.now();
  for (const [k, v] of explainCache.entries()) {
    if (now - v.ts > 86400000) explainCache.delete(k);
  }
  const today = getTodayKey();
  for (const k of dailyUserCount.keys()) {
    if (!k.startsWith(today)) dailyUserCount.delete(k);
  }
};

// Grounded "Explain Why" helper: cites DB explanation & topic first, uses Groq only to clarify clearly in Hindi.
export const explainQuestionGrounded = async (
  uid: number,
  questionId: number
): Promise<{ ok: boolean; text: string; source: 'cache' | 'db' | 'rag' }> => {
  const res = await pool.query(
    'SELECT id, subject, topic, question_text, option_a, option_b, option_c, option_d, correct_option, explanation, status FROM questions WHERE id=$1',
    [questionId]
  ).catch(() => ({ rows: [] }));

  if (res.rows.length === 0) return { ok: false, text: 'यह प्रश्न डेटाबेस में नहीं मिला।', source: 'db' };
  const q = res.rows[0];
  const optMap: Record<string, string> = { A: q.option_a, B: q.option_b, C: q.option_c, D: q.option_d };
  const rightOpt = `${q.correct_option}) ${optMap[String(q.correct_option || 'A').trim().toUpperCase()] || ''}`;
  const baseText =
    `<b>प्रश्न #${q.id}</b> (${q.subject}${q.topic ? ' • ' + q.topic : ''})\n` +
    `✅ <b>उत्तर:</b> ${rightOpt}\n` +
    `📌 <b>स्रोत व्याख्या:</b> ${q.explanation || 'व्याख्या उपलब्ध नहीं।'}\n` +
    `🔎 <b>Status:</b> ${q.status === 'verified' ? 'AI-Audited Verified ✓' : 'Un-audited (verify before exam)'}`;

  const cached = explainCache.get(questionId);
  if (cached) return { ok: true, text: `${baseText}\n\n${cached.text}`, source: 'cache' };

  const quotaKey = `${getTodayKey()}:${uid}`;
  const used = dailyUserCount.get(quotaKey) || 0;
  const keys = collectGroqKeys();
  if (keys.length === 0 || used >= DAILY_LIMIT_PER_USER) {
    return { ok: true, text: baseText, source: 'db' };
  }

  try {
    dailyUserCount.set(quotaKey, used + 1);
    const r = await fetchWithTimeout('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${keys[(ragKeyCursor++) % keys.length]}` },
      body: JSON.stringify({
        model: 'openai/gpt-oss-20b',
        temperature: 0.2,
        max_completion_tokens: 450,
        messages: [
          {
            role: 'system',
            content:
              'You are a careful Hindi exam tutor. Explain strictly using the provided question, answer, and DB explanation. ' +
              'Give a concise 3-4 line step-by-step Hindi explanation plus 1 quick memory tip. ' +
              'If the provided answer/explanation itself looks factually wrong, warn the student clearly and suggest /reportq.'
          },
          {
            role: 'user',
            content: JSON.stringify({
              subject: q.subject, topic: q.topic, q: q.question_text,
              options: optMap, marked_correct: q.correct_option, db_explanation: q.explanation
            })
          }
        ]
      })
    }, 15000);

    if (!r.ok) return { ok: true, text: baseText, source: 'db' };
    const data: any = await r.json().catch(() => ({}));
    const aiNote = String(data?.choices?.[0]?.message?.content || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim().substring(0, 700);
    if (!aiNote) return { ok: true, text: baseText, source: 'db' };
    const formatted = `🤖 <b>आसान व्याख्या:</b>\n${aiNote.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}`;
    explainCache.set(questionId, { text: formatted, ts: Date.now() });
    return { ok: true, text: `${baseText}\n\n${formatted}`, source: 'rag' };
  } catch (err) {
    logErr('explainQuestionGrounded', err);
    return { ok: true, text: baseText, source: 'db' };
  }
};
