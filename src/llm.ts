import OpenAI from "openai";
import type { ChatCompletionMessage } from "openai/resources/chat/completions";
import { config } from "./config.js";
import type { ChatTurn } from "./memory.js";
import { fetchUrlsContext, thaiNow, webSearch, type SearchResult } from "./search.js";
import { hasPendingThinkBlock, stripThinkingTags } from "./utils.js";

let client: OpenAI | undefined;

function getClient(): OpenAI {
  if (!client) {
    client = new OpenAI({
      apiKey: config.openAiApiKey,
      timeout: config.llmTimeoutMs,
      maxRetries: 1,
      ...(config.openAiBaseUrl ? { baseURL: config.openAiBaseUrl } : {}),
    });
  }
  return client;
}

// จดจำว่า endpoint ปัจจุบันรองรับ native web_search_preview หรือไม่
// เพื่อไม่ให้เสียเวลายิงซ้ำและรอ error ทุกรอบเมื่อใช้ OpenAI / OpenRouter / Ollama
let nativeSearchDisabledUntil = 0;
const NATIVE_SEARCH_COOLDOWN_MS = 10 * 60 * 1000;

export interface Citation {
  url: string;
  title?: string;
}

export interface ChatResult {
  answer: string;
  citations: Citation[];
}

export interface ChatProgressState {
  thinking: boolean;
}

export interface ChatOptions {
  search?: boolean;
  imageUrls?: string[];
  onProgress?: (partialText: string, state: ChatProgressState) => void | Promise<void>;
}

function buildSystemPrompt(): string {
  return [
    config.systemPrompt,
    "",
    "บริบทเวลาปัจจุบัน:",
    `- วันและเวลาปัจจุบัน (เวลาไทย Asia/Bangkok): ${thaiNow()}`,
    "- ใช้ข้อมูลเวลานี้ตอบคำถามเกี่ยวกับวันนี้/วันที่/เวลาปัจจุบันได้ทันทีโดยไม่ต้องเดา",
  ].join("\n");
}

function buildUserContent(
  prompt: string,
  imageUrls?: string[],
): string | OpenAI.Chat.ChatCompletionContentPart[] {
  if (!imageUrls || imageUrls.length === 0) {
    return prompt;
  }
  const parts: OpenAI.Chat.ChatCompletionContentPart[] = [{ type: "text", text: prompt }];
  for (const url of imageUrls.slice(0, 3)) {
    parts.push({ type: "image_url", image_url: { url } });
  }
  return parts;
}

function buildMessages(
  history: ChatTurn[],
  prompt: string,
  imageUrls?: string[],
): OpenAI.Chat.ChatCompletionMessageParam[] {
  return [
    { role: "system", content: buildSystemPrompt() },
    ...history.map(
      (turn) =>
        ({
          role: turn.role,
          content: turn.content,
        }) as OpenAI.Chat.ChatCompletionMessageParam,
    ),
    { role: "user", content: buildUserContent(prompt, imageUrls) },
  ];
}

function getEffectiveMaxTokens(minimum = 0): number {
  return Math.max(config.maxTokens, minimum);
}

/**
 * เรียกโมเดลแบบไม่สตรีม (ใช้กับ native tool calls หรือเป็น fallback เมื่อสตรีมไม่ได้)
 */
async function askModel(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
  options: {
    tools?: OpenAI.Chat.ChatCompletionTool[];
    temperature?: number;
    maxTokens?: number;
  } = {},
): Promise<ChatCompletionMessage | undefined> {
  const temperature = options.temperature ?? config.temperature;
  const initialTokens = getEffectiveMaxTokens(options.maxTokens ?? 0);

  let completion = await getClient().chat.completions.create({
    model: config.model,
    messages,
    temperature,
    max_tokens: initialTokens,
    ...(options.tools ? { tools: options.tools } : {}),
  });

  const firstMessage = completion.choices[0]?.message;
  const answer = extractCleanText(firstMessage);

  // ถ้าเป็น reasoning model แล้วโทเคนไม่พอจน content ว่าง -> retry ด้วยโทเคนที่สูงขึ้น
  if (!answer && !hasCitationBlocks(firstMessage)) {
    const retryTokens = Math.max(initialTokens, config.minResponseTokens, 2400);
    if (retryTokens > initialTokens) {
      completion = await getClient().chat.completions.create({
        model: config.model,
        messages,
        temperature,
        max_tokens: retryTokens,
        ...(options.tools ? { tools: options.tools } : {}),
      });
    }
  }

  return completion.choices[0]?.message;
}

/**
 * เรียกโมเดลแบบสตรีมเพื่อให้ Discord แสดงข้อความคำตอบได้ทันทีที่เริ่มสร้าง
 * หาก endpoint ไม่รองรับ streaming จะสลับไป askModel อัตโนมัติ
 */
async function streamOrAskModel(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
  options: {
    temperature?: number;
    onProgress?: (partialText: string, state: ChatProgressState) => void | Promise<void>;
  } = {},
): Promise<string> {
  const temperature = options.temperature ?? config.temperature;
  const maxTokens = getEffectiveMaxTokens(config.minResponseTokens);

  if (config.streamReplies && options.onProgress) {
    try {
      const stream = await getClient().chat.completions.create({
        model: config.model,
        messages,
        temperature,
        max_tokens: maxTokens,
        stream: true,
      });

      let rawContent = "";
      let sawReasoning = false;
      let lastNotifiedText = "";
      let notifiedThinking = false;

      for await (const chunk of stream) {
        const delta = chunk.choices[0]?.delta as
          | (OpenAI.Chat.ChatCompletionChunk.Choice.Delta & {
              reasoning?: string | null;
              reasoning_content?: string | null;
            })
          | undefined;
        if (!delta) continue;

        if (delta.reasoning_content || delta.reasoning) {
          sawReasoning = true;
        }
        if (typeof delta.content === "string" && delta.content.length > 0) {
          rawContent += delta.content;
        }

        const visible = stripThinkingTags(rawContent, true);
        const thinking =
          (sawReasoning && visible.length === 0) || hasPendingThinkBlock(rawContent);

        if (visible.length > 0 && visible !== lastNotifiedText) {
          lastNotifiedText = visible;
          await options.onProgress(visible, { thinking: false });
        } else if (thinking && !notifiedThinking && visible.length === 0) {
          notifiedThinking = true;
          await options.onProgress("", { thinking: true });
        }
      }

      const finalText = stripThinkingTags(rawContent, false);
      if (finalText.length > 0) {
        return finalText;
      }
    } catch (error) {
      // ถ้า endpoint ไม่รองรับ stream หรือเกิด error ระหว่างสตรีม ลอง non-streaming ต่อ
      console.warn("streaming ไม่สำเร็จ — สลับไปเรียกแบบปกติ:", error);
    }
  }

  const message = await askModel(messages, { temperature, maxTokens });
  const answer = extractAnswer(message);
  if (!answer) {
    throw new Error(
      "ไม่ได้รับคำตอบจากโมเดล (อาจเป็นเพราะ max_tokens น้อยเกินไปสำหรับ reasoning model)",
    );
  }
  return answer;
}

/**
 * ส่งข้อความพร้อม fallback กรณีโมเดลไม่รองรับ image_url
 */
async function executeWithImageFallback(
  history: ChatTurn[],
  prompt: string,
  options: ChatOptions,
  temperature?: number,
): Promise<string> {
  try {
    const messages = buildMessages(history, prompt, options.imageUrls);
    return await streamOrAskModel(messages, {
      temperature,
      onProgress: options.onProgress,
    });
  } catch (error) {
    if (options.imageUrls && options.imageUrls.length > 0 && isBadRequestError(error)) {
      console.warn("โมเดลไม่รองรับรูปภาพ — ลองส่งเฉพาะข้อความแทน");
      const textPrompt = `${prompt}\n\n[หมายเหตุ: ผู้ใช้แนบรูปภาพมาด้วย แต่โมเดลที่ตั้งค่าไว้ยังไม่รองรับการอ่านรูป]`;
      const messages = buildMessages(history, textPrompt);
      return await streamOrAskModel(messages, {
        temperature,
        onProgress: options.onProgress,
      });
    }
    throw error;
  }
}

/**
 * ส่งบทสนทนาให้โมเดลตอบกลับ (ไม่ค้นเว็บ)
 */
export async function chat(
  history: ChatTurn[],
  prompt: string,
  options: ChatOptions = {},
): Promise<string> {
  return executeWithImageFallback(history, prompt, options);
}

/**
 * ถามโมเดลพร้อมค้นข้อมูลจากเว็บ/URL/สภาพอากาศตามความเหมาะสม และคืนคำตอบพร้อมแหล่งอ้างอิง
 */
export async function chatWithSearch(
  history: ChatTurn[],
  prompt: string,
  options: ChatOptions = {},
): Promise<ChatResult> {
  // 0) ถ้าผู้ใช้ส่งลิงก์เว็บมาด้วย ให้อ่านเนื้อหาหน้าเว็บมาเป็นบริบทก่อน
  const urlDocs = await fetchUrlsContext(prompt);
  if (urlDocs.length > 0 && options.search !== true) {
    return answerWithExternalContext(history, prompt, urlDocs, options);
  }

  if (options.search === false) {
    const answer = await chat(history, prompt, options);
    return { answer, citations: [] };
  }

  // 1) ลอง fast-path (Open-Meteo สภาพอากาศสด) ก่อน เพื่อตอบไวกว่า native search มาก
  const preSearch = await maybeRunFastSearch(prompt);
  if (preSearch) {
    const combinedDocs = [...urlDocs, ...preSearch.results];
    return answerWithExternalContext(
      history,
      prompt,
      combinedDocs,
      options,
      preSearch.context,
    );
  }

  // 2) ลอง Kob AI native web search (web_search_preview) ถ้า endpoint ยังใช้งานได้
  if (Date.now() >= nativeSearchDisabledUntil) {
    try {
      const messages = buildMessages(history, prompt, options.imageUrls);
      const tools: OpenAI.Chat.ChatCompletionTool[] = [
        { type: "web_search_preview" } as unknown as OpenAI.Chat.ChatCompletionTool,
      ];

      const message = await askModel(messages, {
        tools,
        temperature: Math.min(config.temperature, 0.5),
      });

      const cleanText = extractCleanText(message);
      const citations = extractCitations(message);

      if (cleanText) {
        return { answer: cleanText, citations };
      }

      // ถ้า Kob AI คืน content = null แต่มีเนื้อหาเว็บใน url_citation.content
      // ให้สรุปด้วยโมเดลแทนการโยนเนื้อหาดิบยาว ๆ ลง Discord
      const citationDocs = extractCitationContentBlocks(message);
      if (citationDocs.length > 0) {
        const summarized = await answerWithExternalContext(
          history,
          prompt,
          citationDocs,
          options,
        );
        return {
          answer: summarized.answer,
          citations: citations.length > 0 ? citations : summarized.citations,
        };
      }

      throw new Error("ไม่ได้รับคำตอบจาก native web search");
    } catch (error) {
      if (isUnsupportedToolError(error)) {
        nativeSearchDisabledUntil = Date.now() + NATIVE_SEARCH_COOLDOWN_MS;
      }
      console.warn("native web search ไม่สำเร็จ — เปลี่ยนไปใช้ fallback:", error);
    }
  }

  // 3) Fallback: DuckDuckGo + Thai/English Wikipedia (+ URLs ถ้ามี)
  return fallbackSearch(history, prompt, urlDocs, options);
}

async function maybeRunFastSearch(prompt: string): Promise<{
  context: string;
  results: SearchResult[];
} | null> {
  const lower = prompt.toLowerCase();
  const isWeather = [
    "อากาศ",
    "อุณหภูมิ",
    "พยากรณ์",
    "ฝนตก",
    "weather",
    "forecast",
    "temperature",
  ].some((kw) => lower.includes(kw));

  if (!isWeather) return null;
  const bundle = await webSearch(prompt, { useNative: false });
  if (!bundle.authoritative) return null;
  return { context: bundle.context, results: bundle.results };
}

/**
 * ค้นเว็บด้วย DuckDuckGo / Wikipedia แล้วให้โมเดลสรุปจากบริบทที่ได้ (รองรับ streaming)
 */
async function fallbackSearch(
  history: ChatTurn[],
  prompt: string,
  extraDocs: SearchResult[],
  options: ChatOptions,
): Promise<ChatResult> {
  const bundle = await webSearch(prompt, { useNative: false });
  const allDocs = [...extraDocs, ...bundle.results];

  return answerWithExternalContext(
    history,
    prompt,
    allDocs,
    options,
    bundle.context,
  );
}

async function answerWithExternalContext(
  history: ChatTurn[],
  prompt: string,
  docs: SearchResult[],
  options: ChatOptions,
  preformattedContext?: string,
): Promise<ChatResult> {
  const contextBody =
    preformattedContext ??
    docs
      .map(
        (doc, idx) =>
          `[${idx + 1}] ${doc.title} (${doc.source})\n${doc.snippet}\nURL: ${doc.url}`,
      )
      .join("\n\n");

  const contextPrompt = [
    "ใช้ข้อมูลอ้างอิงด้านล่างนี้ช่วยตอบคำถามให้ถูกต้อง กระชับ และเป็นธรรมชาติ (ถ้าข้อมูลด้านล่างไม่เพียงพอให้บอกตรง ๆ อย่าเดา):",
    contextBody,
    "",
    `คำถามของผู้ใช้: ${prompt}`,
  ].join("\n");

  const answer = await executeWithImageFallback(
    history,
    contextPrompt,
    options,
    Math.min(config.temperature, 0.5),
  );

  const seen = new Set<string>();
  const citations: Citation[] = [];
  for (const doc of docs) {
    if (!doc.url || seen.has(doc.url)) continue;
    seen.add(doc.url);
    citations.push({ url: doc.url, title: doc.title });
  }

  return { answer, citations };
}

function isBadRequestError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const status = (error as { status?: number }).status;
  return status === 400 || status === 422;
}

function isUnsupportedToolError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const status = (error as { status?: number }).status;
  if (status === 400 || status === 404 || status === 422) return true;
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  return (
    message.includes("web_search") ||
    message.includes("tool") ||
    message.includes("unsupported")
  );
}

/** ดึงข้อความคำตอบหลักของโมเดล (ตัด <think> ออก) */
function extractCleanText(message: ChatCompletionMessage | undefined): string | undefined {
  if (!message) return undefined;

  const raw = message as ChatCompletionMessage & {
    text?: string | null;
  };

  for (const candidate of [message.content, raw.text]) {
    if (typeof candidate !== "string") continue;
    const cleaned = stripThinkingTags(candidate, false);
    if (cleaned.length > 0) return cleaned;
  }

  return undefined;
}

function extractAnswer(message: ChatCompletionMessage | undefined): string | undefined {
  const clean = extractCleanText(message);
  if (clean) return clean;

  // Fallback สุดท้ายเฉพาะกรณีไม่มี content จริง ๆ
  const raw = message as
    | (ChatCompletionMessage & {
        reasoning?: string | null;
        reasoning_content?: string | null;
      })
    | undefined;
  const fallback = raw?.reasoning_content ?? raw?.reasoning;
  if (typeof fallback === "string" && fallback.trim().length > 0) {
    return stripThinkingTags(fallback, false);
  }
  return undefined;
}

interface AnnotationCitation {
  url?: string;
  title?: string;
  content?: string;
}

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

function hasCitationBlocks(message: ChatCompletionMessage | undefined): boolean {
  return getAnnotations(message).some((a) => Boolean(a.url_citation?.content?.trim()));
}

function extractCitationContentBlocks(
  message: ChatCompletionMessage | undefined,
): SearchResult[] {
  const results: SearchResult[] = [];
  for (const annotation of getAnnotations(message)) {
    const c = annotation.url_citation;
    const snippet = c?.content?.trim();
    if (!c?.url || !snippet) continue;
    results.push({
      title: c.title || c.url,
      snippet: snippet.slice(0, 3500),
      url: c.url,
      source: "Web Search",
    });
  }
  return results.slice(0, 5);
}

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
