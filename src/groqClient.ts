import { cleanEnv, fetchWithTimeout } from './config';
import { logErr } from './db';

export const GROQ_BASE_URL = 'https://api.groq.com/openai/v1';

// Ordered strongest-first; automatically filtered against /models and dead-model cache.
export const GROQ_PRIORITY_MODELS = [
  'openai/gpt-oss-120b',
  'llama-3.3-70b-versatile',
  'openai/gpt-oss-20b',
  'qwen/qwen3-32b'
];

const BROWSER_SEARCH_MODELS = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b'];

const deadModels = new Set<string>([
  'gemma2-9b-it',
  'gemma-7b-it',
  'llama3-70b-8192',
  'llama3-8b-8192',
  'mixtral-8x7b-32768'
]);

const cooldownUntil = new Map<string, number>();
const invalidKeyUntil = new Map<string, number>();
let cachedModelsByKey = new Map<string, { list: string[]; ts: number }>();
let keyCursor = 0;

// Security: ONLY read Groq API keys from process.env.GROQ_API_KEY (comma/space/newline separated).
export const collectGroqKeys = (): string[] => {
  const raw = String(process.env.GROQ_API_KEY || '')
    .split(/[\s,|;\n]+/)
    .map((k) => cleanEnv(k).replace(/^Bearer\s+/i, ''))
    .filter((k) => k.startsWith('gsk_') && k.length > 20);
  return Array.from(new Set(raw));
};

export const resetGroqCooldowns = (): void => {
  cooldownUntil.clear();
  invalidKeyUntil.clear();
  cachedModelsByKey.clear();
};

export const pruneGroqCooldowns = (): void => {
  const now = Date.now();
  for (const [k, ts] of cooldownUntil.entries()) if (now > ts) cooldownUntil.delete(k);
  for (const [k, ts] of invalidKeyUntil.entries()) if (now > ts) invalidKeyUntil.delete(k);
};

export const getGroqHealthSummary = (): {
  keysConfigured: number;
  coolingPairs: number;
  invalidKeys: number;
  deadModels: string[];
} => {
  pruneGroqCooldowns();
  return {
    keysConfigured: collectGroqKeys().length,
    coolingPairs: cooldownUntil.size,
    invalidKeys: invalidKeyUntil.size,
    deadModels: Array.from(deadModels)
  };
};

const keyFingerprint = (key: string): string => key.slice(-8);

export const getActiveModelsForKey = async (gKey: string): Promise<string[]> => {
  const fp = keyFingerprint(gKey);
  const cached = cachedModelsByKey.get(fp);
  if (cached && Date.now() - cached.ts < 1800000) {
    return cached.list.filter((m) => !deadModels.has(m));
  }
  const fallback = GROQ_PRIORITY_MODELS.filter((m) => !deadModels.has(m));
  try {
    const r = await fetchWithTimeout(`${GROQ_BASE_URL}/models`, {
      headers: { Authorization: `Bearer ${gKey}` }
    }, 10000);
    if (r.ok) {
      const d: any = await r.json().catch(() => ({}));
      if (Array.isArray(d?.data)) {
        const available = new Set<string>(d.data.map((m: any) => String(m?.id || '')));
        const prioritized = GROQ_PRIORITY_MODELS.filter((m) => available.has(m) && !deadModels.has(m));
        if (prioritized.length > 0) {
          cachedModelsByKey.set(fp, { list: prioritized, ts: Date.now() });
          return prioritized;
        }
      }
    }
  } catch (err) {
    logErr('getActiveModelsForKey', err);
  }
  return fallback;
};

const parseCooldownMs = (retryAfterHeader: string | null, errMsg: string): number => {
  const retrySec = Number(retryAfterHeader || 0);
  if (Number.isFinite(retrySec) && retrySec > 0) {
    return Math.min(Math.max(retrySec * 1000, 15000), 12 * 3600 * 1000);
  }
  const match = errMsg.match(/try again in\s+(?:(\d+)h)?(?:(\d+)m)?(?:([\d.]+)s)?/i);
  if (match && (match[1] || match[2] || match[3])) {
    const h = Number(match[1] || 0);
    const m = Number(match[2] || 0);
    const s = Number(match[3] || 0);
    const total = (h * 3600 + m * 60 + Math.ceil(s)) * 1000;
    if (total > 0) return Math.min(Math.max(total, 15000), 12 * 3600 * 1000);
  }
  if (/tokens per day|requests per day|TPD|RPD/i.test(errMsg)) {
    return 45 * 60 * 1000; // Re-check after 45 min in case rolling quota resets
  }
  return 180 * 1000; // Default 3 min for RPM/TPM burst limit
};

export const stripJsonFences = (raw: string): string =>
  String(raw || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/```json/gi, '')
    .replace(/```/g, '')
    .trim();

export interface GroqJsonCallOptions {
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  schemaName: string;
  schema: Record<string, any>;
  temperature?: number;
  maxTokens?: number;
  reasoningEffort?: 'low' | 'medium' | 'high';
  excludeModel?: string;
  requireDifferentModel?: boolean;
  preferModels?: string[];
  timeoutMs?: number;
  ignoreCooldown?: boolean;
  keyOffset?: number;
}

export interface GroqJsonResult<T = any> {
  ok: boolean;
  model: string;
  data?: T;
  raw?: string;
  rateLimited: boolean;
  error?: string;
}

export const callGroqJson = async <T = any>(opts: GroqJsonCallOptions): Promise<GroqJsonResult<T>> => {
  const keys = collectGroqKeys();
  if (keys.length === 0) {
    return { ok: false, model: '', rateLimited: false, error: 'GROQ_API_KEY missing' };
  }

  const startKey = (keyCursor++ + (opts.keyOffset || 0)) % keys.length;
  let rateLimitedHits = 0;
  let totalAttempts = 0;
  let skippedForDiffModel = 0;
  let lastErr = '';

  const modelOrder = opts.preferModels && opts.preferModels.length > 0
    ? opts.preferModels
    : (() => {
        if (!opts.excludeModel) return GROQ_PRIORITY_MODELS;
        const exFamily = opts.excludeModel.split('/')[0];
        const otherFamilies = GROQ_PRIORITY_MODELS.filter((m) => m !== opts.excludeModel && m.split('/')[0] !== exFamily);
        const sameFamilyOthers = GROQ_PRIORITY_MODELS.filter((m) => m !== opts.excludeModel && m.split('/')[0] === exFamily);
        return [...otherFamilies, ...sameFamilyOthers];
      })();

  for (let mIdx = 0; mIdx < modelOrder.length; mIdx++) {
    const model = modelOrder[mIdx];
    if (deadModels.has(model)) continue;
    if (opts.excludeModel && model === opts.excludeModel) {
      skippedForDiffModel++;
      continue;
    }

    for (let kOff = 0; kOff < keys.length; kOff++) {
      const gKey = keys[(startKey + kOff) % keys.length];
      const fp = keyFingerprint(gKey);
      if (Date.now() < (invalidKeyUntil.get(fp) || 0)) continue;

      const available = await getActiveModelsForKey(gKey);
      if (!available.includes(model)) continue;

      const coolKey = `${fp}:${model}`;
      if (!opts.ignoreCooldown && Date.now() < (cooldownUntil.get(coolKey) || 0)) {
        rateLimitedHits++;
        continue;
      }

      totalAttempts++;
      const isGptOss = model.startsWith('openai/gpt-oss');
      const isQwen = model.startsWith('qwen/');

      const body: Record<string, any> = {
        model,
        messages: opts.messages,
        temperature: opts.temperature ?? 0.0,
        max_completion_tokens: opts.maxTokens ?? (isGptOss ? 3600 : 2400),
        response_format: isGptOss
          ? { type: 'json_schema', json_schema: { name: opts.schemaName, strict: true, schema: opts.schema } }
          : { type: 'json_object' }
      };
      if (isGptOss && opts.reasoningEffort) body.reasoning_effort = opts.reasoningEffort;
      if (isQwen) body.reasoning_effort = 'none';

      try {
        const r = await fetchWithTimeout(
          `${GROQ_BASE_URL}/chat/completions`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${gKey}` },
            body: JSON.stringify(body)
          },
          opts.timeoutMs ?? 35000
        );
        const retryAfter = r.headers.get('retry-after');
        const payload: any = await r.json().catch(() => ({}));

        if (!r.ok || payload?.error) {
          const msg = String(payload?.error?.message || `HTTP ${r.status}`);
          lastErr = `${model}: ${msg.substring(0, 90)}`;
          if (r.status === 401) {
            invalidKeyUntil.set(fp, Date.now() + 3600 * 1000);
            continue;
          }
          if (/decommission|not exist|model_not_found/i.test(msg)) {
            deadModels.add(model);
            break;
          }
          if (r.status === 429 || /rate limit|tokens per|requests per/i.test(msg)) {
            cooldownUntil.set(coolKey, Date.now() + parseCooldownMs(retryAfter, msg));
            rateLimitedHits++;
            continue;
          }
          // Schema incompatibility on a specific model -> try next model
          if (r.status === 400 && /response_format|json_schema|reasoning_effort/i.test(msg)) {
            break;
          }
          continue;
        }

        const rawContent = stripJsonFences(String(payload?.choices?.[0]?.message?.content || ''));
        if (!rawContent) {
          lastErr = `${model}: empty content`;
          continue;
        }
        const parsed = JSON.parse(rawContent) as T;
        return { ok: true, model, data: parsed, raw: rawContent, rateLimited: false };
      } catch (err) {
        lastErr = `${model}: ${err instanceof Error ? err.message.substring(0, 70) : 'error'}`;
        continue;
      }
    }
  }

  const allRateLimited =
    rateLimitedHits > 0 && (totalAttempts === 0 || rateLimitedHits >= totalAttempts);
  const diffModelBlocked = Boolean(opts.requireDifferentModel && opts.excludeModel && skippedForDiffModel > 0 && totalAttempts === 0);
  return {
    ok: false,
    model: '',
    rateLimited: allRateLimited || diffModelBlocked,
    error: diffModelBlocked
      ? `No alternative model available right now (excluding ${opts.excludeModel})`
      : (allRateLimited ? 'All Groq keys/models currently cooling down' : (lastErr || 'Groq call failed'))
  };
};

// Native Groq server-side browser_search (NOTE: cannot be combined with response_format).
export const callGroqWebSearch = async (
  query: string,
  timeoutMs: number = 30000
): Promise<{ ok: boolean; text: string; urls: string[]; model: string; rateLimited: boolean }> => {
  const keys = collectGroqKeys();
  if (keys.length === 0) return { ok: false, text: '', urls: [], model: '', rateLimited: false };

  const startKey = keyCursor++ % keys.length;
  let rateLimitedHits = 0;
  let totalAttempts = 0;

  for (const model of BROWSER_SEARCH_MODELS) {
    if (deadModels.has(model)) continue;

    for (let kOff = 0; kOff < keys.length; kOff++) {
      const gKey = keys[(startKey + kOff) % keys.length];
      const fp = keyFingerprint(gKey);
      if (Date.now() < (invalidKeyUntil.get(fp) || 0)) continue;

      const coolKey = `${fp}:${model}:bsearch`;
      if (Date.now() < (cooldownUntil.get(coolKey) || 0)) {
        rateLimitedHits++;
        continue;
      }
      const modelCoolKey = `${fp}:${model}`;
      if (Date.now() < (cooldownUntil.get(modelCoolKey) || 0)) {
        rateLimitedHits++;
        continue;
      }

      totalAttempts++;
      try {
        const r = await fetchWithTimeout(
          `${GROQ_BASE_URL}/chat/completions`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${gKey}` },
            body: JSON.stringify({
              model,
              messages: [
                {
                  role: 'system',
                  content:
                    'You are a factual web research helper. Search authoritative sources (Wikipedia, PIB, NCERT, official government/exam sites) ' +
                    'and return 3-5 concise verified bullet facts with exact dates, numbers, names, and source URLs. No fluff.'
                },
                { role: 'user', content: query.substring(0, 320) }
              ],
              temperature: 0.1,
              max_completion_tokens: 750,
              tool_choice: 'auto',
              tools: [{ type: 'browser_search' }]
            })
          },
          timeoutMs
        );
        const retryAfter = r.headers.get('retry-after');
        const payload: any = await r.json().catch(() => ({}));

        if (!r.ok || payload?.error) {
          const msg = String(payload?.error?.message || `HTTP ${r.status}`);
          if (r.status === 401) { invalidKeyUntil.set(fp, Date.now() + 3600 * 1000); continue; }
          if (r.status === 429 || /rate limit|tokens per|requests per/i.test(msg)) {
            cooldownUntil.set(coolKey, Date.now() + parseCooldownMs(retryAfter, msg));
            rateLimitedHits++;
            continue;
          }
          if (r.status === 400 || r.status === 404) {
            cooldownUntil.set(coolKey, Date.now() + 3600 * 1000);
            break;
          }
          continue;
        }

        const text = stripJsonFences(String(payload?.choices?.[0]?.message?.content || '')).substring(0, 1400);
        if (!text) continue;
        const urlMatches = text.match(/https?:\/\/[^\s)>"'\]]+/g) || [];
        const urls = Array.from(new Set(urlMatches.map((u) => u.replace(/[.,;:]+$/, '')))).slice(0, 5);
        return { ok: true, text, urls, model, rateLimited: false };
      } catch {
        continue;
      }
    }
  }

  return {
    ok: false,
    text: '',
    urls: [],
    model: '',
    rateLimited: rateLimitedHits > 0 && (totalAttempts === 0 || rateLimitedHits >= totalAttempts)
  };
};
