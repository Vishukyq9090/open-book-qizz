import { makeQuestionHash } from './config';

export interface QuestionDraft {
  question_text: string;
  option_a: string;
  option_b: string;
  option_c: string;
  option_d: string;
  correct_option: string;
  explanation?: string | null;
  is_pyq?: boolean | null;
  pyq_verified?: boolean | null;
  source_name?: string | null;
}

const MISSING_OPT_RE =
  /(?:कोई\s+विकल्प\s+नहीं|सही\s+विकल्प\s+उपलब्ध\s+नहीं|विकल्प\s+उपलब्ध\s+नहीं|विकल्प\s+नहीं\s+है|उपर्युक्त\s+में\s+से\s+कोई\s+सही\s+नहीं\s+है|no\s+correct\s+option|options?\s+(?:are\s+)?not\s+available|data\s+insufficient|cannot\s+be\s+determined\s+from\s+options)/i;

const ORPHAN_MATRA_RE = /^[\u0900-\u0903\u093A-\u094F\u0962-\u0963\s.,;:\-()]+$/;

const FORCED_ROUNDING_RE = /(?:निकटतम(?:\s+विकल्प|\s+मान|\s+उत्तर|\s+रूप)?|closest\s+(?:option|value|answer))/i;

const FAKE_BOILERPLATE_EXP_RE = /^NCERT\s+मानक\s+के\s+अनुसार\s+(?:सही\s+)?उत्तर/i;

const UNVERIFIED_PYQ_TAG_RE = /^\s*\[(?:19|20)\d{2}[^\]]*\]/;

export const validateQuestionDeterministic = (
  q: QuestionDraft
): { ok: boolean; reasons: string[]; qHash: string } => {
  const reasons: string[] = [];

  const qText = String(q.question_text || '').replace(/\s+/g, ' ').trim();
  const opts = [
    String(q.option_a || '').replace(/\s+/g, ' ').trim(),
    String(q.option_b || '').replace(/\s+/g, ' ').trim(),
    String(q.option_c || '').replace(/\s+/g, ' ').trim(),
    String(q.option_d || '').replace(/\s+/g, ' ').trim()
  ];
  const ans = String(q.correct_option || '').trim().toUpperCase();
  const exp = String(q.explanation || '').replace(/\s+/g, ' ').trim();

  if (qText.length < 12) reasons.push('question_too_short');
  if (qText.length > 225) reasons.push('question_too_long_for_telegram');
  if (/\.\.\.$|…$/.test(qText)) reasons.push('question_truncated');
  if (/```/.test(qText)) reasons.push('raw_markdown_in_question');
  if (!q.pyq_verified && UNVERIFIED_PYQ_TAG_RE.test(qText)) {
    reasons.push('unverified_pyq_year_prefix');
  }

  for (let i = 0; i < 4; i++) {
    const o = opts[i];
    const lbl = ['A', 'B', 'C', 'D'][i];
    if (!o) {
      reasons.push(`empty_option_${lbl}`);
      continue;
    }
    if (o.length > 92) reasons.push(`option_${lbl}_too_long_for_telegram`);
    if (ORPHAN_MATRA_RE.test(o)) reasons.push(`orphan_matra_option_${lbl}`);
    if (MISSING_OPT_RE.test(o)) reasons.push(`missing_option_admission_${lbl}`);
  }

  const lowerUnique = new Set(opts.map((o) => o.toLowerCase()));
  if (lowerUnique.size < 4) reasons.push('duplicate_options');

  if (!['A', 'B', 'C', 'D'].includes(ans)) reasons.push('invalid_correct_option');

  if (exp.length < 15) reasons.push('explanation_too_short');
  if (FORCED_ROUNDING_RE.test(exp) && /विकल्प|लगभग|गलत|नहीं|approx|instead|mismatch/i.test(exp)) {
    reasons.push('forced_rounding_explanation');
  }
  if (MISSING_OPT_RE.test(exp)) reasons.push('explanation_admits_missing_option');
  if (FAKE_BOILERPLATE_EXP_RE.test(exp) && exp.length < 70) {
    reasons.push('fake_boilerplate_explanation');
  }

  // Flag unclosed parentheses likely indicating truncation
  const openParens = (qText.match(/\(/g) || []).length;
  const closeParens = (qText.match(/\)/g) || []).length;
  if (Math.abs(openParens - closeParens) > 1) reasons.push('unbalanced_parentheses');

  return {
    ok: reasons.length === 0,
    reasons,
    qHash: makeQuestionHash(qText)
  };
};

export const normalizeDifficulty = (raw?: string): 'Easy' | 'Medium' | 'Hard' | 'Ultra Hard' | 'Max Hard' => {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'easy' || s === 'सरल' || s === 'आसान') return 'Easy';
  if (s === 'hard' || s === 'कठिन') return 'Hard';
  if (s === 'ultra hard' || s === 'अति कठिन') return 'Ultra Hard';
  if (s === 'max hard' || s === 'सर्वाधिक कठिन') return 'Max Hard';
  return 'Medium';
};

export const normalizeLanguage = (raw?: string, subject?: string): 'Hindi' | 'English' | 'bilingual' => {
  if (String(subject || '').toUpperCase() === 'ENGLISH') return 'English';
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'english') return 'English';
  if (s === 'bilingual') return 'bilingual';
  return 'Hindi';
};
