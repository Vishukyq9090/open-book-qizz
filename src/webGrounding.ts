import { cleanEnv, fetchWithTimeout } from './config';
import { callGroqWebSearch } from './groqClient';

export interface WebEvidenceResult {
  evidenceText: string;
  sourceUrls: string[];
  usedLiveSearch: boolean;
  providers: string[];
}

const evidenceCache = new Map<string, { val: WebEvidenceResult; ts: number }>();
const MAX_CACHE_ENTRIES = 160;
const CACHE_TTL_MS = 15 * 60 * 1000;
const USER_AGENT = 'ProfessorQuizBot/5.0 (Educational MCQ fact verification)';

export const pruneEvidenceCache = (): void => {
  const now = Date.now();
  for (const [k, v] of evidenceCache.entries()) {
    if (now - v.ts > CACHE_TTL_MS) evidenceCache.delete(k);
  }
  while (evidenceCache.size > MAX_CACHE_ENTRIES) {
    const first = evidenceCache.keys().next().value;
    if (!first) break;
    evidenceCache.delete(first);
  }
};

const buildSearchQuery = (questionText: string, topic?: string | null): string => {
  const cleaned = String(questionText || '')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[?"'“”‘’।,:;()]/g, ' ')
    .replace(/_{2,}/g, ' ')
    .replace(/\b(?:निम्नलिखित|में\s+से|कौन[\s-]सा|कौन[\s-]सी|कौन[\s-]से|किसे|कब|कहाँ|क्या|है|था|थी|थे|के\s+अनुसार|which\s+of\s+the\s+following|is|are|was|were|the)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const base = cleaned.length >= 8 ? cleaned.substring(0, 120) : String(topic || questionText).substring(0, 100);
  return base.trim();
};

const stripHtml = (s: string): string =>
  String(s || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

// Free official MediaWiki API (works for both hi.wikipedia.org and en.wikipedia.org)
const fetchWikipediaSnippets = async (
  lang: 'hi' | 'en',
  query: string
): Promise<{ snippets: string[]; urls: string[] }> => {
  if (!query || query.length < 4) return { snippets: [], urls: [] };
  const host = `${lang}.wikipedia.org`;
  const searchUrl =
    `https://${host}/w/api.php?action=query&list=search&srlimit=2&utf8=1&format=json&srsearch=${encodeURIComponent(query)}`;
  try {
    const r = await fetchWithTimeout(searchUrl, { headers: { 'User-Agent': USER_AGENT } }, 4500);
    if (!r.ok) return { snippets: [], urls: [] };
    const data: any = await r.json().catch(() => ({}));
    const results = Array.isArray(data?.query?.search) ? data.query.search : [];
    if (results.length === 0) return { snippets: [], urls: [] };

    const snippets: string[] = [];
    const urls: string[] = [];

    const topTitle = String(results[0]?.title || '').trim();
    if (topTitle) {
      const extUrl =
        `https://${host}/w/api.php?action=query&prop=extracts&exintro=1&explaintext=1&exchars=420&redirects=1&format=json&titles=${encodeURIComponent(topTitle)}`;
      const er = await fetchWithTimeout(extUrl, { headers: { 'User-Agent': USER_AGENT } }, 4000).catch(() => null);
      if (er && er.ok) {
        const ed: any = await er.json().catch(() => ({}));
        const pages = ed?.query?.pages || {};
        const firstPage: any = Object.values(pages)[0];
        const extract = String(firstPage?.extract || '').replace(/\s+/g, ' ').trim();
        if (extract.length >= 40) {
          snippets.push(`[Wikipedia:${lang} - ${topTitle}] ${extract.substring(0, 420)}`);
          urls.push(`https://${host}/wiki/${encodeURIComponent(topTitle.replace(/\s+/g, '_'))}`);
        }
      }
    }

    for (const item of results) {
      const title = String(item?.title || '').trim();
      const sn = stripHtml(item?.snippet || '');
      if (sn.length >= 30 && !snippets.some((s) => s.includes(title))) {
        snippets.push(`[Wikipedia:${lang} - ${title}] ${sn.substring(0, 260)}`);
        urls.push(`https://${host}/wiki/${encodeURIComponent(title.replace(/\s+/g, '_'))}`);
      }
    }
    return { snippets, urls };
  } catch {
    return { snippets: [], urls: [] };
  }
};

// Free DuckDuckGo Instant Answer JSON API
const fetchDuckDuckGoInstant = async (query: string): Promise<{ snippets: string[]; urls: string[] }> => {
  if (!query || query.length < 4) return { snippets: [], urls: [] };
  const url = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`;
  try {
    const r = await fetchWithTimeout(url, { headers: { 'User-Agent': USER_AGENT } }, 4000);
    if (!r.ok) return { snippets: [], urls: [] };
    const d: any = await r.json().catch(() => ({}));
    const snippets: string[] = [];
    const urls: string[] = [];
    const abs = String(d?.AbstractText || '').replace(/\s+/g, ' ').trim();
    if (abs.length >= 40) {
      snippets.push(`[DuckDuckGo] ${abs.substring(0, 400)}`);
      if (d?.AbstractURL) urls.push(String(d.AbstractURL));
    }
    return { snippets, urls };
  } catch {
    return { snippets: [], urls: [] };
  }
};

// Optional Tavily hook if user ever adds TAVILY_API_KEY env var
const fetchTavilyIfConfigured = async (query: string): Promise<{ snippets: string[]; urls: string[] }> => {
  const key = cleanEnv(process.env.TAVILY_API_KEY);
  if (!key) return { snippets: [], urls: [] };
  try {
    const r = await fetchWithTimeout(
      'https://api.tavily.com/search',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_key: key, query, max_results: 3, search_depth: 'basic' })
      },
      7000
    );
    if (!r.ok) return { snippets: [], urls: [] };
    const d: any = await r.json().catch(() => ({}));
    const snippets: string[] = [];
    const urls: string[] = [];
    for (const item of Array.isArray(d?.results) ? d.results.slice(0, 3) : []) {
      const content = String(item?.content || '').replace(/\s+/g, ' ').trim();
      if (content.length >= 30) snippets.push(`[Web:${item.title || ''}] ${content.substring(0, 300)}`);
      if (item?.url) urls.push(String(item.url));
    }
    return { snippets, urls };
  } catch {
    return { snippets: [], urls: [] };
  }
};

export const gatherWebEvidence = async (
  questionText: string,
  subject: string,
  topic?: string | null,
  extraHint?: string | null,
  opts: { forceGroqSearch?: boolean; allowGroqSearch?: boolean } = {}
): Promise<WebEvidenceResult> => {
  const query = buildSearchQuery(questionText, topic);
  const cacheKey = `${opts.forceGroqSearch ? 'deep' : 'std'}:${subject}:${query}`;
  const cached = evidenceCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) return cached.val;

  const snippets: string[] = [];
  const urls: string[] = [];
  const providers: string[] = [];

  const [tavily, wikiHi, wikiEn, ddg] = await Promise.all([
    fetchTavilyIfConfigured(`${subject} ${query}`),
    fetchWikipediaSnippets('hi', query),
    fetchWikipediaSnippets('en', query),
    fetchDuckDuckGoInstant(query)
  ]);

  if (tavily.snippets.length) { providers.push('tavily'); snippets.push(...tavily.snippets); urls.push(...tavily.urls); }
  if (wikiHi.snippets.length) { providers.push('wiki-hi'); snippets.push(...wikiHi.snippets); urls.push(...wikiHi.urls); }
  if (wikiEn.snippets.length) { providers.push('wiki-en'); snippets.push(...wikiEn.snippets); urls.push(...wikiEn.urls); }
  if (ddg.snippets.length) { providers.push('ddg'); snippets.push(...ddg.snippets); urls.push(...ddg.urls); }

  let usedLiveSearch = providers.length > 0;
  const allowGroq = opts.allowGroqSearch !== false;
  const needGroqSearch =
    allowGroq &&
    (opts.forceGroqSearch || snippets.join(' ').length < 140) &&
    subject !== 'MATH' &&
    subject !== 'REASONING';

  if (needGroqSearch) {
    const searchPrompt = [
      `Fact-check for Indian competitive exam MCQ (${subject}${topic ? ' / ' + topic : ''}):`,
      questionText.substring(0, 220),
      extraHint ? `Issue to check: ${String(extraHint).substring(0, 140)}` : ''
    ].filter(Boolean).join('\n');
    const groqRes = await callGroqWebSearch(searchPrompt, 25000);
    if (groqRes.ok && groqRes.text) {
      providers.push(`groq-search:${groqRes.model}`);
      snippets.unshift(`[Live Web Search] ${groqRes.text.substring(0, 1100)}`);
      urls.unshift(...groqRes.urls);
      usedLiveSearch = true;
    }
  }

  const evidenceText = snippets.join('\n').substring(0, 1900);
  const result: WebEvidenceResult = {
    evidenceText,
    sourceUrls: Array.from(new Set(urls)).slice(0, 6),
    usedLiveSearch,
    providers
  };

  if (evidenceText.length > 0) {
    evidenceCache.set(cacheKey, { val: result, ts: Date.now() });
    pruneEvidenceCache();
  }
  return result;
};
