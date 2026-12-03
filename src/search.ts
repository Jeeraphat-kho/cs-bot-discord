import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/**
 * โมดูลค้นข้อมูลจากอินเทอร์เน็ตและอ่านบริบทสด
 *
 * ลำดับความสำคัญ:
 * 1. Open-Meteo (ข้อมูลสภาพอากาศสดแบบทันที) / URL Reader (อ่านเนื้อหาจากลิงก์ที่ส่งมา)
 * 2. Kob AI native web search (tools: web_search_preview) — ค้นจริง + citations
 * 3. DuckDuckGo Instant Answer + Wikipedia (TH/EN พร้อมเนื้อหาย่อ) — fallback
 */

const USER_AGENT = "CSCMU45-DiscordBot/1.1 (educational project)";
const DDG_ENDPOINT = "https://api.duckduckgo.com/";
const TH_WIKI_ENDPOINT = "https://th.wikipedia.org/w/api.php";
const EN_WIKI_ENDPOINT = "https://en.wikipedia.org/w/api.php";
const OPEN_METEO_GEO = "https://geocoding-api.open-meteo.com/v1/search";
const OPEN_METEO_FORECAST = "https://api.open-meteo.com/v1/forecast";

const CACHE_TTL_MS = 3 * 60 * 1000;
const MAX_CACHE_ENTRIES = 80;

export interface SearchResult {
  title: string;
  snippet: string;
  url: string;
  source: string;
}

export interface SearchBundle {
  query: string;
  results: SearchResult[];
  /** ข้อมูลบริบทที่แทรกให้โมเดลอ่าน */
  context: string;
  /** true = เป็นคำตอบสดที่แม่นยำแล้ว (เช่น อากาศจาก Open-Meteo) ไม่ต้องไปยิง native search ซ้ำ */
  authoritative?: boolean;
}

const searchCache = new Map<string, { expiresAt: number; bundle: SearchBundle }>();

function getCachedSearch(key: string): SearchBundle | null {
  const entry = searchCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    searchCache.delete(key);
    return null;
  }
  return entry.bundle;
}

function setCachedSearch(key: string, bundle: SearchBundle): void {
  if (bundle.results.length === 0 && !bundle.authoritative) return;
  if (searchCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = searchCache.keys().next().value;
    if (oldest !== undefined) searchCache.delete(oldest);
  }
  searchCache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, bundle });
}

/** เวลาปัจจุบันในเขตเวลาไทย */
export function thaiNow(): string {
  const now = new Date();
  return new Intl.DateTimeFormat("th-TH", {
    dateStyle: "full",
    timeStyle: "medium",
    timeZone: "Asia/Bangkok",
  }).format(now);
}

/** ตัด HTML tags และ decode entities พื้นฐาน */
function stripHtml(text: string): string {
  return text
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&#039;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

async function fetchJson<T>(url: string, timeoutMs = 5000): Promise<T | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { "User-Agent": USER_AGENT },
    });
    if (!response.ok) return null;
    return (await response.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

interface DdgResponse {
  AbstractText?: string;
  AbstractURL?: string;
  Heading?: string;
  RelatedTopics?: Array<{
    Text?: string;
    FirstURL?: string;
    Topics?: Array<{ Text?: string; FirstURL?: string }>;
  }>;
}

async function searchDuckDuckGo(query: string): Promise<SearchResult[]> {
  const url = `${DDG_ENDPOINT}?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`;
  const data = await fetchJson<DdgResponse>(url);
  if (!data) return [];

  const results: SearchResult[] = [];

  if (data.AbstractText && data.AbstractURL) {
    results.push({
      title: data.Heading || query,
      snippet: data.AbstractText,
      url: data.AbstractURL,
      source: "DuckDuckGo",
    });
  }

  for (const topic of data.RelatedTopics ?? []) {
    if (topic.Text && topic.FirstURL) {
      results.push({
        title: topic.Text.split(" - ")[0] || query,
        snippet: topic.Text,
        url: topic.FirstURL,
        source: "DuckDuckGo",
      });
      continue;
    }
    for (const sub of topic.Topics ?? []) {
      if (sub.Text && sub.FirstURL) {
        results.push({
          title: sub.Text.split(" - ")[0] || query,
          snippet: sub.Text,
          url: sub.FirstURL,
          source: "DuckDuckGo",
        });
      }
    }
  }

  return results.slice(0, 4);
}

interface WikiSearchResponse {
  query?: {
    search?: Array<{ title: string; snippet: string; pageid: number }>;
  };
}

interface WikiExtractResponse {
  query?: {
    pages?: Record<
      string,
      {
        title?: string;
        extract?: string;
      }
    >;
  };
}

async function searchWikipedia(
  query: string,
  endpoint: string,
  host: string,
  limit = 2,
): Promise<SearchResult[]> {
  const searchUrl =
    `${endpoint}?action=query&list=search&srsearch=${encodeURIComponent(query)}` +
    `&format=json&srlimit=${limit}&origin=*`;
  const data = await fetchJson<WikiSearchResponse>(searchUrl);
  const hits = data?.query?.search ?? [];
  if (hits.length === 0) return [];

  // ดึงเนื้อหาย่อ (extract) ของบทความแรก ๆ เพื่อให้ AI ได้รายละเอียดครบกว่า snippet
  const pageIds = hits.slice(0, 2).map((h) => h.pageid).join("|");
  const extractUrl =
    `${endpoint}?action=query&prop=extracts&exintro=1&explaintext=1&exchars=900` +
    `&pageids=${pageIds}&format=json&origin=*`;
  const extracts = await fetchJson<WikiExtractResponse>(extractUrl, 4000);
  const pages = extracts?.query?.pages ?? {};

  return hits.map((hit) => {
    const page = pages[String(hit.pageid)];
    const extract = page?.extract?.trim();
    const fallbackSnippet = stripHtml(hit.snippet);
    return {
      title: hit.title,
      snippet: extract && extract.length > fallbackSnippet.length ? extract : fallbackSnippet,
      url: `https://${host}/wiki/${encodeURIComponent(hit.title.replace(/ /g, "_"))}`,
      source: host.startsWith("th.") ? "Wikipedia (TH)" : "Wikipedia (EN)",
    };
  });
}

// ---------- สภาพอากาศสดจาก Open-Meteo (ไม่ใช้ API key และตอบไวมาก) ----------

const WEATHER_HINTS = ["อากาศ", "อุณหภูมิ", "พยากรณ์", "ฝนตก", "weather", "forecast", "temperature"];

const THAI_CITY_ALIASES: Array<[string, string]> = [
  ["กรุงเทพมหานคร", "Bangkok"],
  ["กรุงเทพ", "Bangkok"],
  ["กทม", "Bangkok"],
  ["เชียงใหม่", "Chiang Mai"],
  ["เชียงราย", "Chiang Rai"],
  ["ภูเก็ต", "Phuket"],
  ["ขอนแก่น", "Khon Kaen"],
  ["นครราชสีมา", "Nakhon Ratchasima"],
  ["โคราช", "Nakhon Ratchasima"],
  ["หาดใหญ่", "Hat Yai"],
  ["สงขลา", "Songkhla"],
  ["พัทยา", "Pattaya"],
  ["ชลบุรี", "Chon Buri"],
  ["สุราษฎร์ธานี", "Surat Thani"],
  ["อุบลราชธานี", "Ubon Ratchathani"],
  ["อุดรธานี", "Udon Thani"],
  ["พิษณุโลก", "Phitsanulok"],
  ["นนทบุรี", "Nonthaburi"],
  ["ปทุมธานี", "Pathum Thani"],
  ["ลำปาง", "Lampang"],
  ["ลำพูน", "Lamphun"],
  ["แม่ฮ่องสอน", "Mae Hong Son"],
  ["น่าน", "Nan"],
  ["โตเกียว", "Tokyo"],
  ["ลอนดอน", "London"],
  ["สิงคโปร์", "Singapore"],
  ["โซล", "Seoul"],
];

function isWeatherQuery(query: string): boolean {
  const lower = query.toLowerCase();
  return WEATHER_HINTS.some((kw) => lower.includes(kw));
}

function extractWeatherLocation(query: string): string {
  for (const [thai, en] of THAI_CITY_ALIASES) {
    if (query.includes(thai)) return en;
  }

  const cleaned = query
    .replace(
      /(?:สภาพอากาศ|อากาศ|อุณหภูมิ|พยากรณ์อากาศ|พยากรณ์|ฝนตก|วันนี้|พรุ่งนี้|ตอนนี้|ล่าสุด|เป็นยังไง|เป็นอย่างไร|กี่องศา|ที่|ใน|จังหวัด|เมือง|weather|forecast|temperature|today|now|in|at|\?)/gi,
      " ",
    )
    .replace(/\s+/g, " ")
    .trim();

  return cleaned.length >= 2 ? cleaned : "Bangkok";
}

function describeWmoCode(code?: number): string {
  if (code === undefined) return "ไม่ทราบสภาพท้องฟ้า";
  if (code === 0) return "ท้องฟ้าแจ่มใส";
  if (code <= 3) return "มีเมฆบางส่วนถึงมาก";
  if (code === 45 || code === 48) return "มีหมอก";
  if (code >= 51 && code <= 57) return "ฝนปรอย ๆ";
  if (code >= 61 && code <= 67) return "ฝนตก";
  if (code >= 71 && code <= 77) return "หิมะตก";
  if (code >= 80 && code <= 82) return "ฝนตกเป็นหย่อม ๆ";
  if (code >= 95) return "พายุฝนฟ้าคะนอง";
  return "อากาศแปรปรวน";
}

interface GeoResponse {
  results?: Array<{
    name: string;
    country?: string;
    admin1?: string;
    latitude: number;
    longitude: number;
  }>;
}

interface ForecastResponse {
  current?: {
    temperature_2m?: number;
    apparent_temperature?: number;
    relative_humidity_2m?: number;
    precipitation?: number;
    weather_code?: number;
    wind_speed_10m?: number;
  };
  daily?: {
    time?: string[];
    temperature_2m_max?: number[];
    temperature_2m_min?: number[];
    precipitation_probability_max?: number[];
  };
}

async function searchWeather(query: string): Promise<SearchResult | null> {
  const location = extractWeatherLocation(query);
  const geo = await fetchJson<GeoResponse>(
    `${OPEN_METEO_GEO}?name=${encodeURIComponent(location)}&count=1&language=en&format=json`,
    4000,
  );
  const place = geo?.results?.[0];
  if (!place) return null;

  const forecastUrl =
    `${OPEN_METEO_FORECAST}?latitude=${place.latitude}&longitude=${place.longitude}` +
    `&current=temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,weather_code,wind_speed_10m` +
    `&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max` +
    `&timezone=Asia%2FBangkok&forecast_days=3`;

  const forecast = await fetchJson<ForecastResponse>(forecastUrl, 4000);
  const cur = forecast?.current;
  if (!cur || cur.temperature_2m === undefined) return null;

  const placeLabel = [place.name, place.admin1, place.country].filter(Boolean).join(", ");
  const lines = [
    `สถานที่: ${placeLabel}`,
    `สภาพอากาศตอนนี้: ${describeWmoCode(cur.weather_code)}, อุณหภูมิ ${cur.temperature_2m}°C (รู้สึกเหมือน ${cur.apparent_temperature ?? cur.temperature_2m}°C)`,
    `ความชื้น ${cur.relative_humidity_2m ?? "-"}%, ลม ${cur.wind_speed_10m ?? "-"} km/h, ปริมาณฝนล่าสุด ${cur.precipitation ?? 0} mm`,
  ];

  const days = forecast?.daily?.time ?? [];
  const maxTemps = forecast?.daily?.temperature_2m_max ?? [];
  const minTemps = forecast?.daily?.temperature_2m_min ?? [];
  const rainProbs = forecast?.daily?.precipitation_probability_max ?? [];

  if (days.length > 0) {
    lines.push("พยากรณ์ 3 วัน:");
    for (let i = 0; i < Math.min(3, days.length); i++) {
      lines.push(
        `- ${days[i]}: ต่ำสุด ${minTemps[i] ?? "-"}°C / สูงสุด ${maxTemps[i] ?? "-"}°C (โอกาสฝน ${rainProbs[i] ?? "-"}%)`,
      );
    }
  }

  return {
    title: `สภาพอากาศ ${placeLabel}`,
    snippet: lines.join("\n"),
    url: `https://open-meteo.com/`,
    source: "Open-Meteo",
  };
}

// ---------- อ่านเนื้อหาจาก URL อย่างปลอดภัย (กัน SSRF) ----------

const URL_REGEX = /https?:\/\/[^\s<>()]+/gi;

export function extractUrls(text: string, limit = 2): string[] {
  const matches = text.match(URL_REGEX) ?? [];
  const clean = matches
    .map((u) => u.replace(/[.,;!?)]+$/, ""))
    .filter((u, idx, arr) => arr.indexOf(u) === idx);
  return clean.slice(0, limit);
}

function isPrivateIp(ip: string): boolean {
  if (ip === "::1" || ip === "::") return true;
  const lower = ip.toLowerCase();
  if (lower.startsWith("fe80:") || lower.startsWith("fc") || lower.startsWith("fd")) {
    return true;
  }
  const v4 = lower.startsWith("::ffff:") ? lower.slice(7) : lower;
  const parts = v4.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a = 0, b = 0] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

async function isSafePublicUrl(rawUrl: string): Promise<boolean> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".localhost")
  ) {
    return false;
  }
  if (isIP(host)) {
    return !isPrivateIp(host);
  }
  try {
    const resolved = await lookup(host, { all: true });
    if (resolved.length === 0) return false;
    return resolved.every((addr) => !isPrivateIp(addr.address));
  } catch {
    return false;
  }
}

async function fetchSingleUrlText(rawUrl: string): Promise<SearchResult | null> {
  if (!(await isSafePublicUrl(rawUrl))) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(rawUrl, {
      signal: controller.signal,
      redirect: "manual",
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "text/html, text/plain, application/json;q=0.9",
      },
    });
    if (!response.ok || response.status >= 300) return null;

    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (
      !contentType.includes("text/") &&
      !contentType.includes("application/json") &&
      !contentType.includes("application/xhtml")
    ) {
      return null;
    }

    const rawText = (await response.text()).slice(0, 150_000);
    const titleMatch = rawText.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title = titleMatch?.[1] ? stripHtml(titleMatch[1]) : rawUrl;
    const body = contentType.includes("html") ? stripHtml(rawText) : rawText.trim();
    if (!body) return null;

    return {
      title: title.slice(0, 140),
      snippet: body.slice(0, 2600),
      url: rawUrl,
      source: "Web Page",
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** อ่านเนื้อหาจาก URL ที่ผู้ใช้ส่งมาในข้อความ (ถ้ามี) */
export async function fetchUrlsContext(text: string): Promise<SearchResult[]> {
  const urls = extractUrls(text, 2);
  if (urls.length === 0) return [];
  const fetched = await Promise.all(urls.map((u) => fetchSingleUrlText(u)));
  return fetched.filter((item): item is SearchResult => item !== null);
}

// ---------- Native Web Search (Kob AI) ----------

/**
 * ค้นข้อมูลสดจากอินเทอร์เน็ตผ่าน Kob AI native web search
 * @returns บริบทที่มีคำตอบพร้อมแหล่งอ้างอิง หรือ null ถ้าใช้ไม่ได้
 */
export async function nativeSearch(
  query: string,
  apiKey: string,
  baseUrl: string,
  model: string,
): Promise<string | null> {
  try {
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages: [
          {
            role: "user",
            content: `ค้นหาข้อมูลจากอินเทอร์เน็ตเกี่ยวกับ: ${query}\n\nสรุปข้อมูลที่พบให้ครบถ้วนพร้อมระบุแหล่งอ้างอิง URL`,
          },
        ],
        tools: [{ type: "web_search_preview" }],
        max_tokens: 2000,
      }),
      signal: AbortSignal.timeout(45000),
    });

    if (!response.ok) return null;
    const data = (await response.json()) as {
      choices?: Array<{
        message?: {
          content?: string | null | Array<{ type?: string; text?: string }>;
          annotations?: Array<{
            type?: string;
            url_citation?: {
              url?: string;
              title?: string;
              content?: string;
            };
          }>;
        };
      }>;
    };

    const message = data.choices?.[0]?.message;
    const annotations = message?.annotations ?? [];

    const content = normalizeContent(message?.content);
    const citationBlocks = annotations
      .map((annotation) => annotation.url_citation)
      .filter(
        (citation): citation is {
          url?: string;
          title?: string;
          content?: string;
        } => Boolean(citation?.url),
      );

    const webContents = citationBlocks
      .map((citation) => citation.content?.trim())
      .filter((text): text is string => Boolean(text));

    if (!content && webContents.length === 0) return null;

    const citations = citationBlocks.map(
      (citation, index) =>
        `[${index + 1}] ${citation.title ?? citation.url}\n    ${citation.url}`,
    );

    const lines = [
      `🕐 เวลาปัจจุบัน (เวลาไทย): ${thaiNow()}`,
      `🔍 ผลการค้นหาจากอินเทอร์เน็ต (Kob AI web search) สำหรับ "${query}":`,
    ];

    if (content) {
      lines.push(content);
    } else {
      lines.push(webContents.join("\n\n---\n\n").slice(0, 12000));
    }

    if (citations.length > 0) {
      lines.push("", "📚 แหล่งอ้างอิง:", ...citations);
    }

    return lines.join("\n");
  } catch {
    return null;
  }
}

/** content อาจเป็น string หรือ array ของ content blocks (บางโมเดลคืนแบบนี้เมื่อใช้ web search) */
function normalizeContent(
  content: string | null | Array<{ type?: string; text?: string }> | undefined,
): string {
  if (!content) return "";
  if (typeof content === "string") return content.trim();
  return content
    .map((block) => (typeof block?.text === "string" ? block.text : ""))
    .join("\n")
    .trim();
}

/** ค้นข้อมูลจากหลายแหล่งพร้อมกัน (มี cache + Open-Meteo + Wiki TH/EN + DDG) */
export async function webSearch(
  query: string,
  options: {
    apiKey?: string;
    baseUrl?: string;
    model?: string;
    /** false = ข้าม native web search ไปใช้แหล่งข้อมูลฟรีทันที */
    useNative?: boolean;
  } = {},
): Promise<SearchBundle> {
  const trimmed = query.trim();
  const cacheKey = `${options.useNative === false ? "fb" : "auto"}:${trimmed.toLowerCase()}`;
  const cached = getCachedSearch(cacheKey);
  if (cached) return cached;

  // 0) Fast-path: ถ้าเป็นคำถามสภาพอากาศ ดึงข้อมูลสดจาก Open-Meteo ทันที (<0.5 วินาที)
  if (isWeatherQuery(trimmed)) {
    const weather = await searchWeather(trimmed);
    if (weather) {
      const bundle: SearchBundle = {
        query: trimmed,
        results: [weather],
        authoritative: true,
        context: [
          `🕐 ข้อมูลเวลาปัจจุบัน (เวลาไทย): ${thaiNow()}`,
          `🌤️ ข้อมูลสภาพอากาศล่าสุด (${weather.source}):`,
          weather.snippet,
          `URL: ${weather.url}`,
        ].join("\n"),
      };
      setCachedSearch(cacheKey, bundle);
      return bundle;
    }
  }

  // 1) ลอง native web search ของ Kob AI ก่อน (ถ้าเปิดใช้)
  if (options.useNative !== false && options.apiKey && options.baseUrl && options.model) {
    const native = await nativeSearch(
      trimmed,
      options.apiKey,
      options.baseUrl,
      options.model,
    );
    if (native) {
      const bundle: SearchBundle = {
        query: trimmed,
        results: [],
        context: native,
        authoritative: true,
      };
      setCachedSearch(cacheKey, bundle);
      return bundle;
    }
  }

  // 2) Fallback: DuckDuckGo + Thai Wikipedia + English Wikipedia (พร้อมกัน)
  const hasAscii = /[a-zA-Z]{2,}/.test(trimmed);
  const [ddg, thWiki, enWiki] = await Promise.all([
    searchDuckDuckGo(trimmed),
    searchWikipedia(trimmed, TH_WIKI_ENDPOINT, "th.wikipedia.org", 2),
    hasAscii
      ? searchWikipedia(trimmed, EN_WIKI_ENDPOINT, "en.wikipedia.org", 2)
      : Promise.resolve([] as SearchResult[]),
  ]);

  const seen = new Set<string>();
  const results = [...thWiki, ...enWiki, ...ddg].filter((item) => {
    if (seen.has(item.url)) return false;
    seen.add(item.url);
    return true;
  });

  if (results.length === 0) {
    return {
      query: trimmed,
      results: [],
      context: [
        `🕐 ข้อมูลเวลาปัจจุบัน (เวลาไทย): ${thaiNow()}`,
        `🔍 ค้นหา "${trimmed}" แล้วไม่พบข้อมูลจากแหล่งข้อมูลออนไลน์ที่เข้าถึงได้`,
      ].join("\n"),
    };
  }

  const context = [
    `🕐 ข้อมูลเวลาปัจจุบัน (เวลาไทย): ${thaiNow()}`,
    `🔍 ผลการค้นหาสำหรับ "${trimmed}" (ค้นจริงจากอินเทอร์เน็ต):`,
    ...results.map(
      (item, index) =>
        `[${index + 1}] ${item.title} (${item.source})\n    ${item.snippet}\n    URL: ${item.url}`,
    ),
  ].join("\n");

  const bundle: SearchBundle = { query: trimmed, results, context };
  setCachedSearch(cacheKey, bundle);
  return bundle;
}

/** สร้างข้อความแสดงผลการค้นหาพร้อมลิงก์ */
export function formatSearchResults(bundle: SearchBundle, limit = 5): string {
  if (bundle.results.length === 0) {
    return `🔍 ไม่พบผลลัพธ์สำหรับ "${bundle.query}"`;
  }

  const lines = bundle.results.slice(0, limit).map((item, index) => {
    const snippet =
      item.snippet.length > 220 ? `${item.snippet.slice(0, 220)}...` : item.snippet;
    return `**${index + 1}. ${item.title}**\n${snippet}\n<${item.url}>`;
  });

  return `🔎 ผลการค้นหา: ${bundle.query}\n${lines.join("\n\n")}`;
}

/** คำที่บ่งชี้ว่าถามเรื่องวัน/เวลาปัจจุบัน (ตอบได้ทันทีจากเวลาที่ฉีดเข้า system prompt ไม่ต้องค้นเน็ต) */
const PURE_DATETIME_PATTERNS = [
  /^(?:วันนี้)?(?:วันอะไร|วันที่เท่าไหร่|วันที่เท่าไร|กี่โมง|เวลาเท่าไหร่|เวลาเท่าไร|ปีอะไร|พ\.?ศ\.?\s*อะไร|ค\.?ศ\.?\s*อะไร)\s*\??$/i,
  /^ตอนนี้กี่โมง/i,
];

/**
 * คำที่บ่งชี้ว่าผู้ใช้กำลังถามเรื่องที่ต้องใช้ข้อมูลสดจากเน็ตจริง ๆ
 * (ไม่รวมเครื่องหมาย ? หรือคำถามทั่วไปอย่าง "อะไร/ทำไม/ไหม" เพื่อไม่ให้ช้ากับคำถามปกติ)
 */
const LIVE_KEYWORDS = [
  "ข่าว",
  "ล่าสุด",
  "สภาพอากาศ",
  "อากาศวันนี้",
  "อากาศพรุ่งนี้",
  "อุณหภูมิ",
  "พยากรณ์",
  "ฝนตก",
  "pm2.5",
  "ฝุ่น",
  "ราคาทอง",
  "ราคาน้ำมัน",
  "ราคาหุ้น",
  "ราคาบิทคอยน์",
  "ค่าเงิน",
  "อัตราแลกเปลี่ยน",
  "ผลบอล",
  "ตารางแข่ง",
  "ตารางคะแนน",
  "เวอร์ชันล่าสุด",
  "ออกหรือยัง",
  "เปิดรับสมัคร",
  "วันหยุดราชการ",
  "ใครชนะ",
  "ใครเป็นนายก",
  "เกิดอะไรขึ้น",
  "อัปเดตล่าสุด",
  "latest version",
  "release notes",
  "breaking news",
  "news today",
  "weather",
  "forecast",
  "exchange rate",
  "stock price",
  "bitcoin price",
  "crypto price",
  "match score",
  "standings",
];

const TEMPORAL_LIVE_COMBINATIONS = [
  /(?:วันนี้|ตอนนี้|ล่าสุด|เมื่อวาน|พรุ่งนี้|สัปดาห์นี้|เดือนนี้|ปีนี้|202[5-9])\s*(?:มีอะไร|ข่าว|ราคา|ผล|อากาศ|ฝน|เปิด|ปิด|แข่ง)/i,
  /(?:ราคา|ข่าว|สถานะ|ผล|ตาราง|เวอร์ชัน|release|price|score|status)\s*(?:วันนี้|ตอนนี้|ล่าสุด|today|now|latest)/i,
];

/** ตัดคำสั่งค้นหาออกจากคำถาม เช่น "ค้นหา X" -> "X" */
export function stripSearchPrefix(query: string): string {
  return query
    .replace(/^\s*(?:ค้นหา|ค้น|search|google|หาข้อมูล|เช็คข่าว)\s*[:：]?\s*/i, "")
    .trim();
}

/**
 * ตัดสินใจว่าคำถามนี้จำเป็นต้องค้นข้อมูลสดจากอินเทอร์เน็ตหรือไม่
 * ออกแบบให้แม่นยำขึ้นเพื่อลด latency ของคำถามเขียนโค้ด/ความรู้ทั่วไป/คุยเล่น
 */
export function shouldSearch(query: string): boolean {
  const text = query.trim();
  if (text.length < 3) return false;

  // คำสั่งค้นหาชัดเจน -> ค้นเสมอ
  if (/^\s*(?:ค้นหา|ค้น|search|google|หาข้อมูล|เช็คข่าว)\s+/i.test(text)) {
    return true;
  }

  // คำถามวัน/เวลาปัจจุบัน -> ตอบได้ทันทีจาก system prompt (เร็วกว่าค้นเน็ต 10 เท่า)
  if (PURE_DATETIME_PATTERNS.some((pattern) => pattern.test(text))) {
    return false;
  }

  const lower = text.toLowerCase();
  if (LIVE_KEYWORDS.some((keyword) => lower.includes(keyword))) {
    return true;
  }

  if (TEMPORAL_LIVE_COMBINATIONS.some((pattern) => pattern.test(text))) {
    return true;
  }

  return false;
}
