/**
 * โมดูลค้นข้อมูลจากอินเทอร์เน็ต
 *
 * ลำดับความสำคัญ:
 * 1. Kob AI native web search (tools: web_search_preview) — ค้นจริง + citations
 * 2. DuckDuckGo Instant Answer — fallback
 * 3. Wikipedia — fallback
 */

const USER_AGENT = "CSCMU45-DiscordBot/1.0 (educational project)";
const DDG_ENDPOINT = "https://api.duckduckgo.com/";
const WIKI_ENDPOINT = "https://th.wikipedia.org/w/api.php";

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

/** ตัด HTML tags ออกจาก snippet ของ Wikipedia */
function stripHtml(text: string): string {
  return text
    .replace(/<[^>]*>/g, "")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&#039;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
}

async function fetchJson<T>(url: string, timeoutMs = 8000): Promise<T | null> {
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

  return results.slice(0, 5);
}

interface WikiResponse {
  query?: {
    search?: Array<{ title: string; snippet: string; pageid: number }>;
  };
}

async function searchWikipedia(query: string): Promise<SearchResult[]> {
  const url =
    `${WIKI_ENDPOINT}?action=query&list=search&srsearch=${encodeURIComponent(query)}` +
    `&format=json&srlimit=3&origin=*`;
  const data = await fetchJson<WikiResponse>(url);
  const hits = data?.query?.search ?? [];

  return hits.map((hit) => ({
    title: hit.title,
    snippet: stripHtml(hit.snippet),
    url: `https://th.wikipedia.org/wiki/${encodeURIComponent(hit.title.replace(/ /g, "_"))}`,
    source: "Wikipedia",
  }));
}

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
      signal: AbortSignal.timeout(60000),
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

    // Kob AI คืนเนื้อหาเว็บไว้ใน annotations[].url_citation.content
    // บางครั้ง content อาจเป็น null หรือเป็น array ของ blocks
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
      // รวมเนื้อหาจากแหล่งอ้างอิง (จำกัดความยาวรวม)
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

/** ค้นข้อมูลจากหลายแหล่งพร้อมกัน */
export async function webSearch(
  query: string,
  options: {
    apiKey?: string;
    baseUrl?: string;
    model?: string;
    /** false = ข้าม native web search ไปใช้ DuckDuckGo/Wikipedia ทันที */
    useNative?: boolean;
  } = {},
): Promise<SearchBundle> {
  const trimmed = query.trim();

  // 1) ลอง native web search ของ Kob AI ก่อน (คุณภาพดีที่สุด)
  if (options.useNative !== false && options.apiKey && options.baseUrl && options.model) {
    const native = await nativeSearch(
      trimmed,
      options.apiKey,
      options.baseUrl,
      options.model,
    );
    if (native) {
      return {
        query: trimmed,
        results: [],
        context: native,
      };
    }
  }

  // 2) Fallback: DuckDuckGo + Wikipedia
  const [ddg, wiki] = await Promise.all([
    searchDuckDuckGo(trimmed),
    searchWikipedia(trimmed),
  ]);

  const seen = new Set<string>();
  const results = [...ddg, ...wiki].filter((item) => {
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
        `[${index + 1}] ${item.title}\n    ${item.snippet}\n    URL: ${item.url}`,
    ),
  ].join("\n");

  return { query: trimmed, results, context };
}

/** สร้างข้อความแสดงผลการค้นหาพร้อมลิงก์ (ใช้กับคำสั่ง /search) */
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

/**
 * คำที่บ่งชี้ว่าผู้ใช้กำลังถามเรื่องที่ต้องใช้ข้อมูลล่าสุดจากเน็ต
 */
const LIVE_KEYWORDS = [
  "วันนี้",
  "ตอนนี้",
  "เพิ่ง",
  "ล่าสุด",
  "ข่าว",
  "สภาพอากาศ",
  "อุณหภูมิ",
  "ฝน",
  "ราคา",
  "ค่าเงิน",
  "เศรษฐกิจ",
  "ผลบอล",
  "สถานะ",
  "ตาราง",
  "เวลา",
  "วันที่",
  "ประเทศ",
  "ประวัติ",
  "ใคร",
  "อะไร",
  "กี่",
  "เท่าไหร่",
  "วิธี",
  "ทำอย่างไร",
  "คืออะไร",
  "แปลว่า",
  "หนังสือ",
  "เพลง",
  "หนัง",
  "เกม",
  "เวอร์ชัน",
  "release",
  "latest",
  "news",
  "today",
  "now",
  "weather",
  "price",
  "score",
  "how to",
  "what is",
  "who is",
  "when",
];

const QUESTION_MARKERS = ["?", "ไหม", "อะไร", "ไหน", "เมื่อไหร่", "อย่างไร", "ทำไม"];

/** ตัดคำสั่งค้นหาออกจากคำถาม เช่น "ค้นหา X" -> "X" */
export function stripSearchPrefix(query: string): string {
  return query
    .replace(/^\s*(?:ค้นหา|ค้น|search|หา|google)\s*[:：]?\s*/i, "")
    .trim();
}

/**
 * เดาว่าคำถามนี้ต้องการข้อมูลสดจากอินเทอร์เน็ตหรือไม่
 */
export function shouldSearch(query: string): boolean {
  const text = query.trim().toLowerCase();
  if (text.length < 3) return false;

  // คำถามที่มีคำสั่งค้นชัดเจน -> ค้นเสมอ
  if (/^\s*(?:ค้นหา|ค้น|search|google)\s+/i.test(query)) return true;

  const hasLiveKeyword = LIVE_KEYWORDS.some((keyword) => text.includes(keyword));
  const hasQuestionMarker = QUESTION_MARKERS.some((marker) =>
    text.includes(marker.toLowerCase()),
  );

  return hasLiveKeyword || hasQuestionMarker;
}
