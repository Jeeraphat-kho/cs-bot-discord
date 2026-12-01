import {
  ChatInputCommandInteraction,
  SlashCommandBuilder,
  SlashCommandOptionsOnlyBuilder,
  EmbedBuilder,
  REST,
  MessageFlags,
} from "discord.js";
import { config } from "./config.js";
import { addTurn, clearHistory, getHistory } from "./memory.js";
import { chatWithSearch } from "./llm.js";
import { shouldSearch, stripSearchPrefix } from "./search.js";
import { runExclusive } from "./queue.js";

export interface CommandDefinition {
  data: SlashCommandBuilder | SlashCommandOptionsOnlyBuilder;
  execute: (interaction: ChatInputCommandInteraction) => Promise<void>;
}

/**
 * Discord ให้เวลาตอบ slash command ครั้งแรกเพียง 3 วินาที
 * แต่หลัง deferReply แล้วสามารถแก้ข้อความภายหลังได้นานถึง ~15 นาที
 * คำสั่งที่ต้องค้นเว็บ (15-30 วินาที) จึงต้อง defer ทันทีทุกครั้ง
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
 * ตรวจสอบว่าช่องของ slash command อยู่ในรายการที่อนุญาตหรือไม่
 * รองรับทั้งชื่อช่อง ("ai"), channel ID และ thread ที่อยู่ใต้ช่องที่อนุญาต
 */
function isAllowedChannel(interaction: ChatInputCommandInteraction): boolean {
  if (config.allowedChannels.length === 0) return true;

  const channel = interaction.channel;
  if (!channel) return false;
  if (config.allowedChannels.includes(interaction.channelId)) return true;

  const names: string[] = [];
  if ("name" in channel && typeof channel.name === "string") {
    names.push(channel.name);
  }

  const parent = "parent" in channel ? channel.parent : undefined;
  if (parent) {
    if (config.allowedChannels.includes(parent.id)) return true;
    if ("name" in parent && typeof parent.name === "string") names.push(parent.name);
  }

  return names.some((name) => config.allowedChannels.includes(name));
}

/**
 * บอทตอบได้เฉพาะช่องที่อนุญาตเท่านั้น (ค่าเริ่มต้นคือช่อง ai)
 * ถ้าอยู่ช่องอื่นจะตอบแบบ ephemeral เพื่อไม่รบกวนช่องนั้น
 */
async function ensureAllowed(interaction: ChatInputCommandInteraction): Promise<boolean> {
  if (isAllowedChannel(interaction)) return true;

  const allowed = config.allowedChannels.join(", ");
  await interaction.reply({
    content: `🚫 บอทตอบได้เฉพาะช่อง \`${allowed}\` เท่านั้น — ย้ายไปช่องนั้นแล้วลองใหม่ครับ`,
    flags: MessageFlags.Ephemeral,
  });
  return false;
}

/** แสดงสถานะระหว่างรอ (web search ใช้เวลานาน) */
async function showWorking(interaction: ChatInputCommandInteraction, text: string): Promise<void> {
  try {
    await interaction.editReply(text);
  } catch {
    // แก้ข้อความไม่สำเร็จก็ปล่อยไป ไม่เป็นไร
  }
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

      const prompt = interaction.options.getString("message", true);
      const key = `channel:${interaction.channelId}`;
      const useSearch = shouldSearch(prompt);

      if (useSearch) {
        await showWorking(interaction, "🔄 กำลังค้นข้อมูลจากอินเทอร์เน็ต...");
      }

      const { answer, citations } = await runExclusive(key, async () => {
        const result = await chatWithSearch(getHistory(key), prompt, {
          search: useSearch,
        });
        addTurn(key, { role: "user", content: prompt });
        addTurn(key, { role: "assistant", content: result.answer });
        return result;
      });

      const embed = new EmbedBuilder()
        .setDescription(answer.slice(0, 4000))
        .setFooter({ text: interaction.user.username })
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

      await interaction.editReply({ embeds: [embed] });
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

      const prompt = interaction.options.getString("message", true);
      const useSearch = shouldSearch(prompt);

      if (useSearch) {
        await showWorking(interaction, "🔄 กำลังค้นข้อมูลจากอินเทอร์เน็ต...");
      }

      const { answer } = await chatWithSearch([], prompt, { search: useSearch });
      await interaction.editReply(answer.slice(0, 4000));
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

      const query = stripSearchPrefix(interaction.options.getString("query", true));
      await showWorking(interaction, "🔄 กำลังค้นข้อมูลจากอินเทอร์เน็ต...");

      const { answer, citations } = await chatWithSearch([], query, { search: true });

      const embed = new EmbedBuilder()
        .setDescription(answer.slice(0, 4000))
        .setFooter({ text: interaction.user.username })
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

      await interaction.editReply({ embeds: [embed] });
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
      const embed = new EmbedBuilder()
        .setTitle("ข้อมูลบอท AI")
        .addFields(
          { name: "โมเดล", value: config.model, inline: true },
          { name: "ความจำสูงสุด", value: `${config.maxHistory} ข้อความ`, inline: true },
          { name: "Prefix", value: config.prefix, inline: true },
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

      const rest = new REST({ version: "10" }).setToken(config.token);
      const app = (await rest.get(`/applications/${config.clientId}`)) as {
        flags?: number;
      };

      // bit 18 = GATEWAY_MESSAGE_CONTENT, bit 19 = GATEWAY_MESSAGE_CONTENT_LIMITED
      const flags = app.flags ?? 0;
      const messageContentEnabled =
        (flags & (1 << 18)) !== 0 || (flags & (1 << 19)) !== 0;

      const embed = new EmbedBuilder()
        .setTitle("สถานะบอท AI")
        .addFields(
          { name: "โมเดล", value: config.model, inline: true },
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
];

export function findCommand(name: string): CommandDefinition | undefined {
  return commands.find((command) => command.data.name === name);
}
