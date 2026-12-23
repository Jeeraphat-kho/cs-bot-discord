import {
  ChannelType,
  ChatInputCommandInteraction,
  SlashCommandBuilder,
  SlashCommandOptionsOnlyBuilder,
  SlashCommandSubcommandsOnlyBuilder,
  EmbedBuilder,
  PermissionFlagsBits,
  REST,
  MessageFlags,
} from "discord.js";
import { config } from "./config.js";
import { addTurn, clearHistory, getHistory, getMemoryStats } from "./memory.js";
import { chatWithSearch, type Citation } from "./llm.js";
import { shouldSearch, stripSearchPrefix } from "./search.js";
import { runExclusive } from "./queue.js";
import { ttsCommand } from "./tts-command.js";
import { isAllowedChannelFor, splitText } from "./utils.js";

export interface CommandDefinition {
  data:
    | SlashCommandBuilder
    | SlashCommandOptionsOnlyBuilder
    | SlashCommandSubcommandsOnlyBuilder;
  execute: (interaction: ChatInputCommandInteraction) => Promise<void>;
}

const STREAM_EDIT_INTERVAL_MS = 950;
let cachedIntentStatus: { value: boolean; expiresAt: number } | null = null;

/**
 * Discord ให้เวลาตอบ slash command ครั้งแรกเพียง 3 วินาที
 * แต่หลัง deferReply แล้วสามารถแก้ข้อความภายหลังได้นานถึง ~15 นาที
 */
async function defer(interaction: ChatInputCommandInteraction): Promise<boolean> {
  try {
    await interaction.deferReply();
    return true;
  } catch (error) {
    console.error("deferReply ไม่สำเร็จ:", error);
    return false;
  }
}

/**
 * บอทตอบได้เฉพาะช่องที่อนุญาตเท่านั้น
 * ถ้าอยู่ช่องอื่นจะตอบแบบ ephemeral เพื่อไม่รบกวนช่องนั้น
 */
async function ensureAllowed(interaction: ChatInputCommandInteraction): Promise<boolean> {
  if (isAllowedChannelFor(config.allowedChannels, interaction.channelId, interaction.channel)) {
    return true;
  }

  const allowed = config.allowedChannels.join(", ");
  await interaction.reply({
    content: `🚫 บอทตอบได้เฉพาะช่อง \`${allowed}\` เท่านั้น — ย้ายไปช่องนั้นแล้วลองใหม่ครับ`,
    flags: MessageFlags.Ephemeral,
  });
  return false;
}

/** แสดงสถานะระหว่างรอ */
async function showWorking(interaction: ChatInputCommandInteraction, text: string): Promise<void> {
  try {
    await interaction.editReply(text);
  } catch {
    // แก้ข้อความไม่สำเร็จก็ปล่อยไป ไม่เป็นไร
  }
}

/** สร้างตัวอัปเดตคำตอบแบบสตรีมเข้า slash command (จำกัดความถี่ไม่ให้ชน rate limit) */
function createInteractionStreamer(interaction: ChatInputCommandInteraction, maxPreview = 1900) {
  let lastEditAt = 0;
  let shownThinking = false;
  let inFlight: Promise<void> = Promise.resolve();

  const onProgress = (partialText: string, state: { thinking: boolean }): void => {
    const now = Date.now();
    if (!partialText && state.thinking && !shownThinking && now - lastEditAt >= 400) {
      shownThinking = true;
      lastEditAt = now;
      inFlight = inFlight.then(async () => {
        try {
          await interaction.editReply("💭 กำลังคิดคำตอบ...");
        } catch {
          // ignore transient edit error
        }
      });
      return;
    }

    if (!partialText) return;
    if (lastEditAt !== 0 && now - lastEditAt < STREAM_EDIT_INTERVAL_MS) return;
    if (lastEditAt === 0 && partialText.length < 16) return;

    lastEditAt = now;
    const preview =
      partialText.length > maxPreview
        ? `${partialText.slice(0, maxPreview - 4)}...▌`
        : `${partialText} ▌`;

    inFlight = inFlight.then(async () => {
      try {
        await interaction.editReply(preview);
      } catch {
        // ignore transient edit error
      }
    });
  };

  return {
    onProgress,
    flush: () => inFlight,
  };
}

function buildResultEmbed(
  answer: string,
  citations: Citation[],
  username: string,
): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setDescription(answer.slice(0, 4000))
    .setFooter({ text: username })
    .setTimestamp();

  if (citations.length > 0) {
    embed.addFields({
      name: "📚 แหล่งอ้างอิง",
      value: citations
        .slice(0, 8)
        .map((c, i) => `[${i + 1}](${c.url})${c.title ? ` ${c.title}` : ""}`)
        .join("\n")
        .slice(0, 1000),
    });
  }

  return embed;
}

function formatUptime(seconds: number): string {
  const total = Math.floor(seconds);
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m ${total % 60}s`;
}

async function resolveSendableChannel(
  interaction: ChatInputCommandInteraction,
  channelId: string,
) {
  const targetChannel = await interaction.client.channels.fetch(channelId).catch(() => null);

  if (
    !targetChannel ||
    !("send" in targetChannel) ||
    typeof targetChannel.send !== "function"
  ) {
    await interaction.editReply("❌ ไม่พบช่องที่ระบุ หรือไม่สามารถส่งข้อความไปยังช่องนี้ได้");
    return null;
  }

  if (
    interaction.guild?.members.me &&
    "permissionsFor" in targetChannel &&
    typeof targetChannel.permissionsFor === "function"
  ) {
    const perms = targetChannel.permissionsFor(interaction.guild.members.me);
    const canSend = targetChannel.isThread()
      ? perms?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessagesInThreads])
      : perms?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages]);

    if (!canSend) {
      await interaction.editReply(`🚫 บอทไม่มีสิทธิ์ส่งข้อความในช่อง <#${targetChannel.id}>`);
      return null;
    }
  }

  return targetChannel;
}

export const commands: CommandDefinition[] = [
  {
    data: new SlashCommandBuilder()
      .setName("chat")
      .setDescription("คุยเล่นกับบอท AI ในช่องนี้")
      .addStringOption((option) =>
        option
          .setName("message")
          .setDescription("สิ่งที่อยากคุยกับบอท")
          .setRequired(true),
      ),
    execute: async (interaction) => {
      if (!(await ensureAllowed(interaction))) return;
      if (!(await defer(interaction))) return;

      const rawPrompt = interaction.options.getString("message", true).trim();
      const speaker = interaction.user.displayName || interaction.user.username;
      const key = `channel:${interaction.channelId}`;
      const useSearch = shouldSearch(rawPrompt);
      const cleaned = useSearch ? stripSearchPrefix(rawPrompt) : rawPrompt;
      const question = cleaned.length >= 3 ? cleaned : rawPrompt;

      if (useSearch) {
        await showWorking(interaction, "🔄 กำลังค้นข้อมูลจากอินเทอร์เน็ต...");
      }

      const streamer = createInteractionStreamer(interaction);

      const { answer, citations } = await runExclusive(key, async () => {
        const taggedPrompt = `[${speaker}]: ${question}`;
        const result = await chatWithSearch(getHistory(key), taggedPrompt, {
          search: useSearch,
          onProgress: streamer.onProgress,
        });
        addTurn(key, { role: "user", content: taggedPrompt });
        addTurn(key, { role: "assistant", content: result.answer });
        return result;
      });

      await streamer.flush();
      const embed = buildResultEmbed(answer, citations, interaction.user.username);
      await interaction.editReply({ content: "", embeds: [embed] });
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName("ask")
      .setDescription("ถามคำถามทั่วไปกับบอท AI (ไม่บันทึกลงความจำ)")
      .addStringOption((option) =>
        option
          .setName("message")
          .setDescription("คำถามของคุณ")
          .setRequired(true),
      ),
    execute: async (interaction) => {
      if (!(await ensureAllowed(interaction))) return;
      if (!(await defer(interaction))) return;

      const rawPrompt = interaction.options.getString("message", true).trim();
      const useSearch = shouldSearch(rawPrompt);
      const cleaned = useSearch ? stripSearchPrefix(rawPrompt) : rawPrompt;
      const question = cleaned.length >= 3 ? cleaned : rawPrompt;

      if (useSearch) {
        await showWorking(interaction, "🔄 กำลังค้นข้อมูลจากอินเทอร์เน็ต...");
      }

      const streamer = createInteractionStreamer(interaction);
      const { answer, citations } = await chatWithSearch([], question, {
        search: useSearch,
        onProgress: streamer.onProgress,
      });

      await streamer.flush();
      const sources =
        citations.length > 0
          ? `\n\n📚 แหล่งอ้างอิง: ${citations
              .slice(0, 5)
              .map((c) => `<${c.url}>`)
              .join(" ")}`
          : "";

      const chunks = splitText(answer + sources);
      await interaction.editReply(chunks[0]!);
      for (const chunk of chunks.slice(1)) {
        await interaction.followUp(chunk);
      }
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName("search")
      .setDescription("ค้นข้อมูลจากอินเทอร์เน็ต")
      .addStringOption((option) =>
        option
          .setName("query")
          .setDescription("คำค้นหา เช่น สภาพอากาศวันนี้ หรือข่าวล่าสุด")
          .setRequired(true),
      ),
    execute: async (interaction) => {
      if (!(await ensureAllowed(interaction))) return;
      if (!(await defer(interaction))) return;

      const rawQuery = interaction.options.getString("query", true);
      const query = stripSearchPrefix(rawQuery) || rawQuery.trim();
      await showWorking(interaction, "🔄 กำลังค้นข้อมูลจากอินเทอร์เน็ต...");

      const streamer = createInteractionStreamer(interaction);
      const { answer, citations } = await chatWithSearch([], query, {
        search: true,
        onProgress: streamer.onProgress,
      });

      await streamer.flush();
      const embed = buildResultEmbed(answer, citations, interaction.user.username);
      await interaction.editReply({ content: "", embeds: [embed] });
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName("reset")
      .setDescription("ล้างความจำการสนทนาของช่องนี้"),
    execute: async (interaction) => {
      clearHistory(`channel:${interaction.channelId}`);
      await interaction.reply("🧹 ล้างความจำการสนทนาของช่องนี้แล้ว");
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName("botinfo")
      .setDescription("ดูข้อมูลของบอท"),
    execute: async (interaction) => {
      const mem = getMemoryStats();
      const embed = new EmbedBuilder()
        .setTitle("ข้อมูลบอท AI")
        .addFields(
          { name: "โมเดล", value: config.model, inline: true },
          { name: "ความจำสูงสุด", value: `${config.maxHistory} ข้อความ`, inline: true },
          { name: "Prefix", value: config.prefix, inline: true },
          {
            name: "สตรีมคำตอบ",
            value: config.streamReplies ? "⚡ เปิดใช้งาน" : "ปิด",
            inline: true,
          },
          {
            name: "ความจำที่เก็บอยู่",
            value: `${mem.channels} ห้อง (${mem.turns} ข้อความ)`,
            inline: true,
          },
          { name: "Uptime", value: formatUptime(process.uptime()), inline: true },
        )
        .setTimestamp();
      await interaction.reply({ embeds: [embed] });
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName("status")
      .setDescription("ตรวจสอบสถานะการเชื่อมต่อและสิทธิ์ของบอท"),
    execute: async (interaction) => {
      if (!(await defer(interaction))) return;

      let messageContentEnabled: boolean;
      if (cachedIntentStatus && Date.now() < cachedIntentStatus.expiresAt) {
        messageContentEnabled = cachedIntentStatus.value;
      } else {
        const rest = new REST({ version: "10" }).setToken(config.token);
        const app = (await rest.get(`/applications/${config.clientId}`)) as {
          flags?: number;
        };

        // bit 18 = GATEWAY_MESSAGE_CONTENT, bit 19 = GATEWAY_MESSAGE_CONTENT_LIMITED
        const flags = app.flags ?? 0;
        messageContentEnabled =
          (flags & (1 << 18)) !== 0 || (flags & (1 << 19)) !== 0;
        cachedIntentStatus = {
          value: messageContentEnabled,
          expiresAt: Date.now() + 60_000,
        };
      }

      const mem = getMemoryStats();
      const embed = new EmbedBuilder()
        .setTitle("สถานะบอท AI")
        .addFields(
          { name: "โมเดล", value: config.model, inline: true },
          { name: "Uptime", value: formatUptime(process.uptime()), inline: true },
          {
            name: "Message Content Intent",
            value: messageContentEnabled
              ? "✅ เปิดแล้ว — บอทอ่านข้อความใน channel ได้"
              : "❌ ยังไม่เปิด — บอทตอบได้เฉพาะ slash command",
            inline: false,
          },
          {
            name: "ช่องที่บอทตอบได้",
            value:
              config.allowedChannels.length > 0
                ? config.allowedChannels.join(", ")
                : "ทุกช่อง",
            inline: false,
          },
          {
            name: "การบันทึกความจำ",
            value: mem.persisted ? "💾 บันทึกลงไฟล์อัตโนมัติ" : "🧠 เก็บใน RAM",
            inline: true,
          },
        )
        .setFooter({
          text: messageContentEnabled
            ? "พร้อมคุยเล่นได้เลย"
            : "เปิดที่ Developer Portal > Bot > Privileged Gateway Intents",
        })
        .setTimestamp();

      await interaction.editReply({ embeds: [embed] });
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName("send")
      .setDescription("ส่งข้อความไปยังช่องอื่นในเซิร์ฟเวอร์ (ส่งตรงตามข้อความที่พิมพ์)")
      .addChannelOption((option) =>
        option
          .setName("channel")
          .setDescription("ช่องที่ต้องการให้บอทส่งข้อความไป")
          .addChannelTypes(
            ChannelType.GuildText,
            ChannelType.GuildAnnouncement,
            ChannelType.PublicThread,
            ChannelType.PrivateThread,
            ChannelType.AnnouncementThread,
          )
          .setRequired(true),
      )
      .addStringOption((option) =>
        option
          .setName("message")
          .setDescription("ข้อความที่ต้องการส่ง")
          .setRequired(true),
      ),
    async execute(interaction) {
      if (!(await ensureAllowed(interaction))) return;

      const targetOption = interaction.options.getChannel("channel", true);
      const messageText = interaction.options.getString("message", true).trim();

      if (!messageText) {
        await interaction.reply({
          content: "⚠️ กรุณาระบุข้อความที่ต้องการส่งด้วยครับ",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      const targetChannel = await resolveSendableChannel(interaction, targetOption.id);
      if (!targetChannel) return;

      try {
        for (const chunk of splitText(messageText, 1950)) {
          await targetChannel.send(chunk);
        }
        await interaction.editReply(`✅ ส่งข้อความไปยัง <#${targetChannel.id}> เรียบร้อยแล้ว`);
      } catch (error) {
        console.error("ส่งข้อความไปยังช่องอื่นไม่สำเร็จ:", error);
        await interaction.editReply(
          `❌ ส่งข้อความไปยัง <#${targetChannel.id}> ไม่สำเร็จ (กรุณาตรวจสอบสิทธิ์ของบอทในช่องนั้น)`,
        );
      }
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName("send-by")
      .setDescription("ถาม AI แล้วให้บอทส่งคำตอบไปยังช่องอื่นในเซิร์ฟเวอร์")
      .addChannelOption((option) =>
        option
          .setName("channel")
          .setDescription("ช่องที่ต้องการให้บอทส่งคำตอบไป")
          .addChannelTypes(
            ChannelType.GuildText,
            ChannelType.GuildAnnouncement,
            ChannelType.PublicThread,
            ChannelType.PrivateThread,
            ChannelType.AnnouncementThread,
          )
          .setRequired(true),
      )
      .addStringOption((option) =>
        option
          .setName("message")
          .setDescription("คำถามหรือข้อความที่ต้องการให้ AI ตอบ")
          .setRequired(true),
      ),
    async execute(interaction) {
      if (!(await ensureAllowed(interaction))) return;

      const targetOption = interaction.options.getChannel("channel", true);
      const rawPrompt = interaction.options.getString("message", true).trim();

      if (!rawPrompt) {
        await interaction.reply({
          content: "⚠️ กรุณาระบุคำถามหรือข้อความด้วยครับ",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      const targetChannel = await resolveSendableChannel(interaction, targetOption.id);
      if (!targetChannel) return;

      const useSearch = shouldSearch(rawPrompt);
      const cleaned = useSearch ? stripSearchPrefix(rawPrompt) : rawPrompt;
      const question = cleaned.length >= 3 ? cleaned : rawPrompt;

      await showWorking(
        interaction,
        useSearch ? "🔄 กำลังค้นข้อมูลจากอินเทอร์เน็ต..." : "💭 กำลังคิดคำตอบ...",
      );

      try {
        const speaker = interaction.user.displayName || interaction.user.username;
        const targetKey = `channel:${targetChannel.id}`;
        const { answer, citations } = await runExclusive(targetKey, async () => {
          const taggedPrompt = `[${speaker}]: ${question}`;
          const result = await chatWithSearch(getHistory(targetKey), taggedPrompt, {
            search: useSearch,
          });
          addTurn(targetKey, { role: "user", content: taggedPrompt });
          addTurn(targetKey, { role: "assistant", content: result.answer });
          return result;
        });

        const sources =
          citations.length > 0
            ? `\n\n📚 แหล่งอ้างอิง: ${citations
                .slice(0, 5)
                .map((c) => `<${c.url}>`)
                .join(" ")}`
            : "";

        for (const chunk of splitText(answer + sources, 1950)) {
          await targetChannel.send(chunk);
        }
        await interaction.editReply(`✅ ส่งคำตอบไปยัง <#${targetChannel.id}> เรียบร้อยแล้ว`);
      } catch (error) {
        console.error("ส่งคำตอบไปยังช่องอื่นไม่สำเร็จ:", error);
        await interaction.editReply(
          `❌ ส่งคำตอบไปยัง <#${targetChannel.id}> ไม่สำเร็จ (กรุณาตรวจสอบสิทธิ์ของบอทในช่องนั้น)`,
        );
      }
    },
  },
  ttsCommand,
];

export function findCommand(name: string): CommandDefinition | undefined {
  return commands.find((command) => command.data.name === name);
}
