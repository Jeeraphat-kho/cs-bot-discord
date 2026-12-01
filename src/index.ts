import { createServer } from "node:http";
import {
  Client,
  Events,
  GatewayIntentBits,
  Message,
  MessageFlags,
  Partials,
} from "discord.js";
import { config, validateConfig } from "./config.js";
import { chatWithSearch } from "./llm.js";
import { addTurn, getHistory } from "./memory.js";
import { commands, findCommand } from "./commands.js";
import { runExclusive } from "./queue.js";
import { shouldSearch, stripSearchPrefix } from "./search.js";
import { errorMessage, removeMention, splitText } from "./utils.js";

let client: Client;

// ป้องกันการตอบกลับซ้ำในช่องเดียวกันจากผู้ใช้คนเดียวกัน
const lastReplyAt = new Map<string, number>();

function createClient(useMessageContent: boolean): Client {
  const intents: GatewayIntentBits[] = [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
  ];

  if (useMessageContent) {
    intents.push(GatewayIntentBits.MessageContent, GatewayIntentBits.DirectMessages);
  }

  const created = new Client({
    intents,
    partials: [Partials.Channel, Partials.Message],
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
    if (!useMessageContent) {
      console.warn(
        "⚠️  กำลังทำงานโหมด slash-command only (เปิด Message Content Intent ใน Developer Portal เพื่อให้บอทอ่านข้อความใน channel ได้)",
      );
    }
  });

  created.on(Events.MessageCreate, (message) => {
    void handleMessage(message);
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
 * (Unknown interaction / already acknowledged)
 */
function isExpiredInteraction(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: number }).code;
  return code === 10062 || code === 40060 || error.message.includes("Unknown interaction");
}

async function handleMessage(message: Message): Promise<void> {
  if (message.author.bot || message.author.id === client.user?.id) return;
  if (!message.guild) return; // รองรับเฉพาะในเซิร์ฟเวอร์ก่อน

  const content = message.content.trim();

  // บอทคุยได้เฉพาะช่องที่อนุญาตเท่านั้น
  if (!isAllowedChannel(message)) return;

  // 1) โหมด @บอท
  if (message.mentions.users.has(client.user!.id)) {
    const prompt = removeMention(content, client.user!.id);
    if (!prompt) {
      await message.reply("ว่าไงครับ? พิมพ์คำถามมาได้เลย 😊");
      return;
    }
    await respond(message, prompt);
    return;
  }

  // 2) โหมด prefix
  if (config.prefix && content.startsWith(config.prefix)) {
    const prompt = content.slice(config.prefix.length).trim();
    if (!prompt) return;
    await respond(message, prompt);
  }
}

/**
 * ตรวจสอบว่าช่องนี้อยู่ในรายการที่อนุญาตให้บอทตอบได้หรือไม่
 * ถ้าไม่ได้ตั้ง ALLOWED_CHANNELS = ทุกช่อง
 */
function isAllowedChannel(message: Message): boolean {
  if (config.allowedChannels.length === 0) return true;
  if (config.allowedChannels.includes(message.channelId)) return true;

  // ตรวจจากชื่อช่อง และจากช่องแม่ (กรณีเป็น thread ภายในช่องที่อนุญาต)
  const names: string[] = [];
  if ("name" in message.channel && typeof message.channel.name === "string") {
    names.push(message.channel.name);
  }
  const parent = "parent" in message.channel ? message.channel.parent : undefined;
  if (parent) {
    if (config.allowedChannels.includes(parent.id)) return true;
    if ("name" in parent && typeof parent.name === "string") names.push(parent.name);
  }

  return names.some((name) => config.allowedChannels.includes(name));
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

  await runExclusive(key, async () => {
    try {
      // ถ้าคำถามเกี่ยวกับข้อมูลล่าสุด ให้โมเดลค้นเว็บเอง (พร้อมแหล่งอ้างอิง)
      const useSearch = shouldSearch(prompt);

      // ถ้าผู้ใช้พิมพ์ "ค้นหา ..." ให้ตัดคำสั่งออกก่อนส่งให้โมเดล
      const cleaned = useSearch ? stripSearchPrefix(prompt) : prompt;
      const question = cleaned.length >= 3 ? cleaned : prompt;

      const { answer, citations } = await chatWithSearch(getHistory(key), question, {
        search: useSearch,
      });

      addTurn(key, { role: "user", content: question });
      addTurn(key, { role: "assistant", content: answer });

      const sources =
        citations.length > 0
          ? `\n\n📚 แหล่งอ้างอิง: ${citations
              .slice(0, 5)
              .map((c) => `<${c.url}>`)
              .join(" ")}`
          : "";

      const chunks = splitText(answer + sources);
      await message.reply(chunks[0]!);
      const channel = message.channel;
      if ("send" in channel && typeof channel.send === "function") {
        for (const chunk of chunks.slice(1)) {
          await channel.send(chunk);
        }
      }
    } catch (error) {
      console.error("ตอบข้อความไม่สำเร็จ:", error);
      await message.reply(`❌ ตอบไม่สำเร็จ: ${errorMessage(error)}`);
    }
  });
}

/**
 * เปิด HTTP server เล็ก ๆ ไว้ตรวจสุขภาพ (health check)
 * แพลตฟอร์มคลาวด์หลายเจ้า (Fly.io / Render) ต้องการ URL ที่ตอบกลับ 200
 * และบางเจ้าจะกำหนด PORT ให้เราใช้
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
