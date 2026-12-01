import OpenAI from "openai";
import type { ChatCompletionMessage } from "openai/resources/chat/completions";
import { config } from "./config.js";
import type { ChatTurn } from "./memory.js";
import { webSearch } from "./search.js";

let client: OpenAI | undefined;

function getClient(): OpenAI {
  if (!client) {
    client = new OpenAI({
      apiKey: config.openAiApiKey,
      ...(config.openAiBaseUrl ? { baseURL: config.openAiBaseUrl } : {}),
    });
  }
  return client;
}

export interface Citation {
  url: string;
  title?: string;
}

export interface ChatResult {
  answer: string;
  citations: Citation[];
}

function buildMessages(history: ChatTurn[], prompt: string): OpenAI.Chat.ChatCompletionMessageParam[] {
  return [
    { role: "system", content: config.systemPrompt },
    ...history.map(
      (turn) =>
        ({
          role: turn.role,
          content: turn.content,
        }) as OpenAI.Chat.ChatCompletionMessageParam,
    ),
    { role: "user", content: prompt },
  ];
}

/**
 * เรียกโมเดลและดึงคำตอบออกมา (พร้อม retry สำหรับ reasoning model)
 * @param tools เครื่องมือที่ให้โมเดลใช้ เช่น web_search_preview
 */
async function askModel(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
  tools?: OpenAI.Chat.ChatCompletionTool[],
): Promise<ChatCompletionMessage | undefined> {
  let completion = await getClient().chat.completions.create({
    model: config.model,
    messages,
    temperature: 0.8,
    max_tokens: config.maxTokens,
    ...(tools ? { tools } : {}),
  });

  let answer = extractAnswer(completion.choices[0]?.message);

  // reasoning model อาจใช้โทเคนไปกับการคิดจนหมดก่อนตอบ -> ลองให้โทเคนเพิ่มอีกครั้ง
  if (!answer) {
    completion = await getClient().chat.completions.create({
      model: config.model,
      messages,
      temperature: 0.8,
      max_tokens: Math.max(config.maxTokens, config.minResponseTokens),
      ...(tools ? { tools } : {}),
    });
    answer = extractAnswer(completion.choices[0]?.message);
  }

  return completion.choices[0]?.message;
}

/**
 * ส่งบทสนทนาให้โมเดลตอบกลับ
 * @param history ประวัติก่อนหน้าของช่องนั้น (อาจว่าง)
 * @param prompt ข้อความใหม่จากผู้ใช้
 * @param options.search เปิดให้โมเดลค้นข้อมูลสดจากอินเทอร์เน็ต
 */
export async function chat(
  history: ChatTurn[],
  prompt: string,
  options: { search?: boolean } = {},
): Promise<string> {
  const tools: OpenAI.Chat.ChatCompletionTool[] | undefined = options.search
    ? [{ type: "web_search_preview" } as unknown as OpenAI.Chat.ChatCompletionTool]
    : undefined;

  const message = await askModel(buildMessages(history, prompt), tools);
  const answer = extractAnswer(message);

  if (!answer) {
    throw new Error(
      "ไม่ได้รับคำตอบจากโมเดล (อาจเป็นเพราะ max_tokens น้อยเกินไปสำหรับ reasoning model)",
    );
  }

  return answer;
}

/**
 * ถามโมเดลโดยเปิดให้ค้นเว็บ และคืนคำตอบพร้อมแหล่งอ้างอิง
 *
 * ลำดับที่ใช้:
 * 1. Kob AI native web search (web_search_preview) — ได้คำตอบพร้อมแหล่งอ้างอิง
 * 2. ถ้า native ล้มเหลว (โมเดลไม่รองรับ / API ผิดพลาด) จะ fallback ไปที่
 *    DuckDuckGo + Wikipedia แล้วให้โมเดลสรุปจากบริบทที่ค้นได้
 */
export async function chatWithSearch(
  history: ChatTurn[],
  prompt: string,
  options: { search?: boolean } = {},
): Promise<ChatResult> {
  if (options.search === false) {
    const answer = await chat(history, prompt, { search: false });
    return { answer, citations: [] };
  }

  const messages = buildMessages(history, prompt);
  const tools: OpenAI.Chat.ChatCompletionTool[] = [
    { type: "web_search_preview" } as unknown as OpenAI.Chat.ChatCompletionTool,
  ];

  try {
    const message = await askModel(messages, tools);
    const answer = extractAnswer(message);

    if (!answer) {
      throw new Error("ไม่ได้รับคำตอบจากโมเดล");
    }

    return { answer, citations: extractCitations(message) };
  } catch (error) {
    console.warn("native web search ไม่สำเร็จ — เปลี่ยนไปใช้ fallback:", error);
    return fallbackSearch(history, prompt);
  }
}

/**
 * ค้นเว็บด้วย DuckDuckGo / Wikipedia แล้วให้โมเดลสรุปจากบริบทที่ได้
 */
async function fallbackSearch(history: ChatTurn[], prompt: string): Promise<ChatResult> {
  const bundle = await webSearch(prompt, {
    useNative: false,
  });

  const contextPrompt = [
    "ข้อมูลจากการค้นหาอินเทอร์เน็ต (อาจไม่ครบถ้วน ให้ตอบเฉพาะสิ่งที่มีในข้อมูลนี้):",
    bundle.context,
    "",
    `คำถามของผู้ใช้: ${prompt}`,
  ].join("\n");

  const messages = buildMessages(history, contextPrompt);
  const message = await askModel(messages);
  const answer = extractAnswer(message);

  if (!answer) {
    throw new Error("ไม่ได้รับคำตอบจากโมเดล (ทั้งแบบ native และ fallback)");
  }

  const citations: Citation[] = bundle.results.map((result) => ({
    url: result.url,
    title: result.title,
  }));

  return { answer, citations };
}

/**
 * reasoning model อาจคืน content = null แล้วเก็บคำตอบไว้ในฟิลด์อื่น
 * จึงต้องไล่หาคำตอบจากหลายฟิลด์
 */
function extractAnswer(message: ChatCompletionMessage | undefined): string | undefined {
  if (!message) return undefined;

  const raw = message as ChatCompletionMessage & {
    reasoning?: string | null;
    reasoning_content?: string | null;
    text?: string | null;
  };

  const candidates = [
    message.content,
    raw.reasoning_content,
    raw.reasoning,
    raw.text,
  ];

  for (const candidate of candidates) {
    const text = typeof candidate === "string" ? candidate.trim() : "";
    if (text.length > 0) return text;
  }

  // โหมด web search ของ Kob AI อาจคืน content = null
  // แล้วเก็บเนื้อหาเว็บไว้ใน annotations[].url_citation.content แทน
  const blocks = getAnnotations(message)
    .map((annotation) => annotation.url_citation?.content?.trim())
    .filter((text): text is string => Boolean(text));

  if (blocks.length > 0) {
    return blocks.join("\n\n---\n\n").slice(0, 12000);
  }

  return undefined;
}

interface AnnotationCitation {
  url?: string;
  title?: string;
  content?: string;
}

/** ดึง annotations (ผลการค้นเว็บ) ออกจากข้อความของโมเดล */
function getAnnotations(
  message: ChatCompletionMessage | undefined,
): Array<{ url_citation?: AnnotationCitation }> {
  const raw = message as
    | (ChatCompletionMessage & {
        annotations?: Array<{ url_citation?: AnnotationCitation }>;
      })
    | undefined;
  return raw?.annotations ?? [];
}

/** ดึงลิงก์แหล่งอ้างอิงจากผลการค้นเว็บ */
function extractCitations(message: ChatCompletionMessage | undefined): Citation[] {
  const citations: Citation[] = [];
  const seen = new Set<string>();

  for (const annotation of getAnnotations(message)) {
    const citation = annotation.url_citation;
    if (!citation?.url || seen.has(citation.url)) continue;
    seen.add(citation.url);
    citations.push({ url: citation.url, title: citation.title });
  }

  return citations;
}
