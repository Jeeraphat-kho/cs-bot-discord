import { createServer } from "node:http";
import {
  ActivityType,
  Client,
  Events,
  GatewayIntentBits,
  Message,
  MessageFlags,
  Partials,
} from "discord.js";
import { config, validateConfig } from "./config.js";
import { chatWithSearch } from "./llm.js";
import { addTurn, getHistory, hasHistory, seedHistory, type ChatTurn } from "./memory.js";
import { commands, findCommand } from "./commands.js";
import { runExclusive } from "./queue.js";
import { startReminderScheduler } from "./reminders.js";
import { shouldSearch, stripSearchPrefix } from "./search.js";
import { handleVoiceStateUpdate, speakMessage } from "./tts.js";
import { errorMessage, isAllowedChannelFor, removeMention, splitText } from "./utils.js";

let client: Client;

// ป้องกันการตอบกลับซ้ำในช่องเดียวกันจากผู้ใช้คนเดียวกัน
const lastReplyAt = new Map<string, number>();

const STREAM_EDIT_INTERVAL_MS = 950;
const MAX_TEXT_ATTACHMENT_BYTES = 20_000;
const TEXT_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".js",
  ".ts",
  ".tsx",
  ".jsx",
  ".py",
  ".java",
  ".c",
  ".cpp",
  ".cc",
  ".h",
  ".hpp",
  ".cs",
  ".go",
  ".rs",
  ".php",
  ".rb",
  ".json",
  ".yaml",
  ".yml",
  ".toml",
  ".sql",
  ".html",
  ".css",
  ".scss",
  ".sh",
  ".bash",
  ".log",
  ".csv",
  ".xml",
]);

function createClient(useMessageContent: boolean): Client {
  const intents: GatewayIntentBits[] = [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildVoiceStates,
  ];

  if (useMessageContent) {
    intents.push(GatewayIntentBits.MessageContent, GatewayIntentBits.DirectMessages);
  }

  const created = new Client({
    intents,
    partials: [Partials.Channel, Partials.Message],
    // ใช้ Custom Status เพื่อแสดงข้อความตรงตัว ไม่มีคำว่า "กำลังเล่น" นำหน้า
    presence: {
      status: "online",
      activities: [{ name: "Custom Status", state: config.botActivity, type: ActivityType.Custom }],
    },
  });

  created.on(Events.Error, (error) => {
    console.error("เกิดข้อผิดพลาดในการเชื่อมต่อ Discord:", error);
  });

  created.on(Events.ShardDisconnect, (event, shardId) => {
    console.warn(
      `Shard ${shardId} ถูกตัดการเชื่อมต่อ (code ${event.code}) — กำลังรอ reconnect อัตโนมัติ...`,
    );
  });

  created.on(Events.ShardResume, (shardId) => {
    console.log(`Shard ${shardId} กลับมาเชื่อมต่อแล้ว`);
  });

  created.once(Events.ClientReady, (ready) => {
    console.log(`บอทออนไลน์แล้ว: ${ready.user.tag}`);
    console.log(`คำสั่งที่ลงทะเบียน: ${commands.map((c) => c.data.name).join(", ")}`);
    startReminderScheduler(ready);
    if (!useMessageContent) {
      console.warn(
        "⚠️  กำลังทำงานโหมด slash-command only (เปิด Message Content Intent ใน Developer Portal เพื่อให้บอทอ่านข้อความใน channel ได้)",
      );
    }
  });

  created.on(Events.MessageCreate, (message) => {
    void handleMessage(message);
  });

  created.on(Events.VoiceStateUpdate, (_oldState, newState) => {
    handleVoiceStateUpdate(newState.guild);
  });

  created.on(Events.InteractionCreate, (interaction) => {
    void (async () => {
      if (!interaction.isChatInputCommand()) return;
      const command = findCommand(interaction.commandName);
      if (!command) return;
      try {
        await command.execute(interaction);
      } catch (error) {
        console.error("คำสั่งล้มเหลว:", error);

        // interaction หมดอายุแล้ว (เช่น ตอบช้าเกิน 3 วินาที) — แจ้งเตือนในช่องแทน
        if (isExpiredInteraction(error)) {
          const channel = interaction.channel;
          if (channel && "send" in channel && typeof channel.send === "function") {
            await channel.send(
              "⏱️ คำสั่งนี้ใช้เวลานานเกินไป (เกินเวลาที่ Discord อนุญาต) กรุณาลองใหม่อีกครั้ง",
            );
          }
          return;
        }

        const content = `❌ เกิดข้อผิดพลาด: ${errorMessage(error)}`;
        try {
          if (interaction.replied || interaction.deferred) {
            await interaction.editReply({ content });
          } else {
            await interaction.reply({ content, flags: MessageFlags.Ephemeral });
          }
        } catch (replyError) {
          console.error("ส่งข้อความแจ้งข้อผิดพลาดไม่สำเร็จ:", replyError);
        }
      }
    })();
  });

  return created;
}

function isDisallowedIntentError(error: unknown): boolean {
  return error instanceof Error && error.message.includes("disallowed intents");
}

/**
 * interaction หมดอายุแล้ว เช่น ตอบช้าเกิน ~15 นาที หรือมีบอทอีกตัวตอบ interaction เดียวกัน
 */
function isExpiredInteraction(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: number }).code;
  return code === 10062 || code === 40060 || error.message.includes("Unknown interaction");
}

async function handleMessage(message: Message): Promise<void> {
  if (message.author.bot || message.author.id === client.user?.id) return;
  if (!message.inGuild()) return; // รองรับเฉพาะในเซิร์ฟเวอร์ก่อน

  // TTS มีช่องของตัวเอง ไม่ขึ้นกับ ALLOWED_CHANNELS
  void speakMessage(message);

  const content = message.content.trim();

  // บอทคุยได้เฉพาะช่องที่อนุญาตเท่านั้น
  if (!isAllowedChannelFor(config.allowedChannels, message.channelId, message.channel)) {
    return;
  }

  const hasAttachments = message.attachments.size > 0;

  // 1) โหมด @บอท
  if (message.mentions.users.has(client.user!.id)) {
    const prompt = removeMention(content, client.user!.id);
    if (!prompt && !hasAttachments && !message.reference?.messageId) {
      await message.reply("ว่าไงครับ? พิมพ์คำถามมาได้เลย 😊");
      return;
    }
    await respond(message, prompt || "ช่วยดูข้อมูลที่แนบ/ข้อความที่ตอบกลับให้หน่อย");
    return;
  }

  // 2) โหมด prefix
  if (config.prefix && content.startsWith(config.prefix)) {
    const prompt = content.slice(config.prefix.length).trim();
    if (!prompt && !hasAttachments && !message.reference?.messageId) return;
    await respond(message, prompt || "ช่วยดูข้อมูลที่แนบ/ข้อความที่ตอบกลับให้หน่อย");
  }
}

/** ดึงข้อความที่ผู้ใช้กด Reply อ้างอิงถึง (ถ้ามี) เพื่อให้บอทเข้าใจบริบท */
async function fetchReferencedContext(message: Message): Promise<string | null> {
  if (!message.reference?.messageId) return null;
  try {
    const ref = await message.fetchReference();
    const author = ref.member?.displayName || ref.author.displayName || ref.author.username;
    const embedText = ref.embeds
      .map((e) => [e.title, e.description].filter(Boolean).join(": "))
      .filter(Boolean)
      .join("\n");
    const rawText = ref.content.trim() || embedText;
    if (!rawText) return null;
    const clipped = rawText.length > 1200 ? `${rawText.slice(0, 1200)}...` : rawText;
    return `[ข้อความที่กำลังตอบกลับ จาก ${author}]:\n"""\n${clipped}\n"""`;
  } catch {
    return null;
  }
}

function getExtension(filename: string): string {
  const idx = filename.lastIndexOf(".");
  return idx >= 0 ? filename.slice(idx).toLowerCase() : "";
}

/** อ่านไฟล์โค้ด/ข้อความ และแยกรูปภาพที่แนบมากับข้อความ */
async function extractAttachments(message: Message): Promise<{
  textBlocks: string[];
  imageUrls: string[];
}> {
  const textBlocks: string[] = [];
  const imageUrls: string[] = [];

  for (const attachment of message.attachments.values()) {
    const contentType = attachment.contentType?.toLowerCase() ?? "";
    const ext = getExtension(attachment.name);

    if (
      contentType.startsWith("image/") ||
      [".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(ext)
    ) {
      if (imageUrls.length < 3) {
        imageUrls.push(attachment.url);
      }
      continue;
    }

    const isTextLike =
      contentType.startsWith("text/") ||
      contentType.includes("json") ||
      contentType.includes("javascript") ||
      contentType.includes("xml") ||
      TEXT_EXTENSIONS.has(ext);

    if (!isTextLike || attachment.size > MAX_TEXT_ATTACHMENT_BYTES || textBlocks.length >= 2) {
      continue;
    }

    try {
      const res = await fetch(attachment.url, { signal: AbortSignal.timeout(4000) });
      if (!res.ok) continue;
      const body = (await res.text()).trim();
      if (!body) continue;
      const clipped = body.length > 6000 ? `${body.slice(0, 6000)}\n...(ตัดบางส่วน)` : body;
      const lang = ext ? ext.slice(1) : "";
      textBlocks.push(`[ไฟล์แนบ: ${attachment.name}]\n\`\`\`${lang}\n${clipped}\n\`\`\``);
    } catch {
      // ข้ามไฟล์ที่โหลดไม่สำเร็จ
    }
  }

  return { textBlocks, imageUrls };
}

/** เติมบริบทล่าสุดจาก Discord channel กรณีบอทเพิ่งรีสตาร์ทและยังไม่มีความจำของห้องนี้ */
async function bootstrapHistoryIfEmpty(message: Message, key: string): Promise<void> {
  if (hasHistory(key)) return;
  try {
    const fetched = await message.channel.messages.fetch({ limit: 7 });
    const botId = client.user?.id;
    const recent = [...fetched.values()]
      .filter((m) => m.id !== message.id)
      .reverse();

    const turns: ChatTurn[] = [];
    for (const item of recent) {
      const text = removeMention(item.content, botId ?? "");
      if (!text || text.startsWith("❌")) continue;
      if (item.author.id === botId) {
        turns.push({ role: "assistant", content: text });
      } else if (!item.author.bot) {
        const name = item.member?.displayName || item.author.displayName || item.author.username;
        turns.push({ role: "user", content: `[${name}]: ${text}` });
      }
    }

    if (turns.length > 0) {
      seedHistory(key, turns);
    }
  } catch {
    // ไม่มีสิทธิ์อ่านประวัติหรือดึงไม่สำเร็จ — ปล่อยผ่านได้
  }
}

function pruneCooldowns(now: number): void {
  if (lastReplyAt.size < 400) return;
  const maxAge = Math.max(config.cooldownMs * 10, 60_000);
  for (const [k, ts] of lastReplyAt.entries()) {
    if (now - ts > maxAge) {
      lastReplyAt.delete(k);
    }
  }
}

/** เปิด typing indicator ต่อเนื่องจนกว่าจะหยุด */
function startTypingLoop(message: Message): () => void {
  const channel = message.channel;
  if (!("sendTyping" in channel) || typeof channel.sendTyping !== "function") {
    return () => undefined;
  }

  const trigger = () => {
    void channel.sendTyping().catch(() => undefined);
  };
  trigger();
  const timer = setInterval(trigger, 8000);
  timer.unref?.();

  return () => clearInterval(timer);
}

async function respond(message: Message, prompt: string): Promise<void> {
  const key = `channel:${message.channelId}`;
  const userKey = `${message.author.id}:${message.channelId}`;
  const now = Date.now();
  const last = lastReplyAt.get(userKey) ?? 0;

  if (now - last < config.cooldownMs) {
    return;
  }
  lastReplyAt.set(userKey, now);
  pruneCooldowns(now);

  await runExclusive(key, async () => {
    const stopTyping = startTypingLoop(message);
    let replyMsg: Message | null = null;
    let lastEditAt = 0;
    let streamChain: Promise<void> = Promise.resolve();

    try {
      const useSearch = shouldSearch(prompt);
      const cleaned = useSearch ? stripSearchPrefix(prompt) : prompt;
      const question = cleaned.length >= 3 ? cleaned : prompt;

      // ดึงบริบทเสริมแบบขนาน (ข้อความที่ reply, ไฟล์/รูปแนบ, ประวัติห้องถ้าว่าง)
      const [refContext, attachments] = await Promise.all([
        fetchReferencedContext(message),
        extractAttachments(message),
        bootstrapHistoryIfEmpty(message, key),
      ]);

      const speaker =
        message.member?.displayName || message.author.displayName || message.author.username;

      const promptParts = [
        refContext,
        `[${speaker}]: ${question}`,
        ...attachments.textBlocks,
      ].filter((part): part is string => Boolean(part));

      const fullPrompt = promptParts.join("\n\n");

      const onProgress = (partialText: string, state: { thinking: boolean }): void => {
        const ts = Date.now();
        if (!partialText) {
          if (state.thinking && !replyMsg && ts - lastEditAt >= 800) {
            lastEditAt = ts;
            streamChain = streamChain.then(async () => {
              if (replyMsg) return;
              try {
                replyMsg = await message.reply("💭 กำลังคิดคำตอบ...");
                stopTyping();
              } catch {
                // ignore
              }
            });
          }
          return;
        }

        if (lastEditAt !== 0 && ts - lastEditAt < STREAM_EDIT_INTERVAL_MS) return;
        if (!replyMsg && partialText.length < 20) return;

        lastEditAt = ts;
        const preview =
          partialText.length > 1900
            ? `${partialText.slice(0, 1896)}...▌`
            : `${partialText} ▌`;

        streamChain = streamChain.then(async () => {
          try {
            if (!replyMsg) {
              replyMsg = await message.reply(preview);
              stopTyping();
            } else {
              await replyMsg.edit(preview);
            }
          } catch {
            // ignore transient stream edit errors
          }
        });
      };

      const { answer, citations } = await chatWithSearch(getHistory(key), fullPrompt, {
        search: useSearch,
        imageUrls: attachments.imageUrls,
        onProgress,
      });

      await streamChain;
      stopTyping();

      addTurn(key, {
        role: "user",
        content: `[${speaker}]: ${question}${attachments.textBlocks.length > 0 ? " [แนบไฟล์]" : ""}`,
      });
      addTurn(key, { role: "assistant", content: answer });

      const sources =
        citations.length > 0
          ? `\n\n📚 แหล่งอ้างอิง: ${citations
              .slice(0, 5)
              .map((c) => `<${c.url}>`)
              .join(" ")}`
          : "";

      const chunks = splitText(answer + sources);
      if (replyMsg) {
        await (replyMsg as Message).edit(chunks[0]!);
      } else {
        await message.reply(chunks[0]!);
      }

      const channel = message.channel;
      if ("send" in channel && typeof channel.send === "function") {
        for (const chunk of chunks.slice(1)) {
          await channel.send(chunk);
        }
      }
    } catch (error) {
      stopTyping();
      await streamChain.catch(() => undefined);
      console.error("ตอบข้อความไม่สำเร็จ:", error);
      const errText = `❌ ตอบไม่สำเร็จ: ${errorMessage(error)}`;
      if (replyMsg) {
        await (replyMsg as Message).edit(errText).catch(() => undefined);
      } else {
        await message.reply(errText).catch(() => undefined);
      }
    }
  });
}

/**
 * เปิด HTTP server เล็ก ๆ ไว้ตรวจสุขภาพ (health check)
 */
function startHealthServer(port: number): void {
  const actualPort = Number(process.env.PORT) || port;

  if (actualPort <= 0) {
    console.log("ปิด health server (HEALTH_PORT=0)");
    return;
  }

  const server = createServer((request, response) => {
    if (request.url === "/health") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ status: "ok", uptime: process.uptime() }));
      return;
    }
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("not found");
  });

  server.listen(actualPort, "0.0.0.0", () => {
    console.log(
      `health server พร้อมใช้งานที่ http://0.0.0.0:${actualPort}/health`,
    );
  });

  server.on("error", (error) => {
    console.error("health server ทำงานไม่ได้:", error);
  });
}

async function main(): Promise<void> {
  // ไม่ให้ process ล้มทั้งตัวเมื่อเกิด error ที่ไม่คาดคิด (PM2 จะ restart ให้)
  process.on("unhandledRejection", (reason) => {
    console.error("Unhandled rejection:", reason);
  });
  process.on("uncaughtException", (error) => {
    console.error("Uncaught exception:", error);
  });

  validateConfig();

  startHealthServer(config.healthPort);

  client = createClient(config.messageContentIntent);

  try {
    await client.login(config.token);
  } catch (error) {
    if (!config.messageContentIntent || !isDisallowedIntentError(error)) {
      throw error;
    }

    console.warn(
      "เปิด Message Content Intent ใน Discord Developer Portal ไม่ได้ — สลับเป็นโหมด slash-command only",
    );
    client = createClient(false);
    await client.login(config.token);
  }
}

main().catch((error) => {
  console.error("บอทเริ่มทำงานไม่สำเร็จ:", error);
  process.exit(1);
});
