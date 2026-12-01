import OpenAI from "openai";
import type { ChatCompletionMessage } from "openai/resources/chat/completions";
import { config } from "./config.js";
import type { ChatTurn } from "./memory.js";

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
  const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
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

  // เปิด web search ของ Kob AI — โมเดลจะค้นเองและแนบลิงก์อ้างอิง
  const tools: OpenAI.Chat.ChatCompletionTool[] | undefined = options.search
    ? [{ type: "web_search_preview" } as unknown as OpenAI.Chat.ChatCompletionTool]
    : undefined;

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

  if (!answer) {
    throw new Error(
      "ไม่ได้รับคำตอบจากโมเดล (อาจเป็นเพราะ max_tokens น้อยเกินไปสำหรับ reasoning model)",
    );
  }

  return answer;
}

export interface Citation {
  url: string;
  title?: string;
}

export interface ChatResult {
  answer: string;
  citations: Citation[];
}

/**
 * ถามโมเดลโดยบังคับให้ค้นเว็บ และคืนคำตอบพร้อมแหล่งอ้างอิง
 */
export async function chatWithSearch(
  history: ChatTurn[],
  prompt: string,
  options: { search?: boolean } = {},
): Promise<ChatResult> {
  const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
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

  const tools: OpenAI.Chat.ChatCompletionTool[] | undefined =
    options.search === false
      ? undefined
      : ([{ type: "web_search_preview" } as unknown as OpenAI.Chat.ChatCompletionTool]);

  let completion = await getClient().chat.completions.create({
    model: config.model,
    messages,
    temperature: 0.8,
    max_tokens: config.maxTokens,
    ...(tools ? { tools } : {}),
  });

  let answer = extractAnswer(completion.choices[0]?.message);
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

  if (!answer) throw new Error("ไม่ได้รับคำตอบจากโมเดล");

  const citations = extractCitations(completion.choices[0]?.message);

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
