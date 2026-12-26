import {
  ChannelType,
  GatewayIntentBits,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from "discord.js";
import type { CommandDefinition } from "./commands.js";
import {
  TTS_VOICES,
  getTtsSettings,
  isTtsActive,
  joinTts,
  killTts,
  leaveTts,
  skipTts,
  updateTtsSettings,
} from "./tts.js";

const READABLE_CHANNEL_TYPES = [
  ChannelType.GuildText,
  ChannelType.GuildVoice,
  ChannelType.GuildAnnouncement,
  ChannelType.PublicThread,
  ChannelType.PrivateThread,
] as const;

/** ตรวจว่าทั้งผู้สั่งและบอทมองเห็นช่องนี้ (กันการสั่งให้อ่านช่องลับที่ตัวเองไม่มีสิทธิ์) */
async function readableChannelError(
  interaction: ChatInputCommandInteraction<"cached">,
  channelId: string,
): Promise<string | null> {
  const channel = await interaction.guild.channels.fetch(channelId).catch(() => null)
    ?? await interaction.client.channels.fetch(channelId).catch(() => null);
  if (!channel || !("permissionsFor" in channel) || channel.guildId !== interaction.guildId) {
    return "❌ ไม่พบช่องที่จะให้อ่าน หรือบอทมองไม่เห็นช่องนั้น — เลือกใหม่ด้วย `/tts channel`";
  }
  const me = await interaction.guild.members.fetchMe();
  if (!channel.permissionsFor(me)?.has(PermissionFlagsBits.ViewChannel)) {
    return `🚫 บอทไม่มีสิทธิ์ดูช่อง <#${channelId}>`;
  }
  if (!channel.permissionsFor(interaction.member)?.has(PermissionFlagsBits.ViewChannel)) {
    return "🚫 คุณไม่มีสิทธิ์ดูช่องที่ตั้งให้อ่าน";
  }
  return null;
}

async function join(interaction: ChatInputCommandInteraction<"cached">): Promise<string> {
  const voiceChannel = interaction.member.voice.channel;
  if (voiceChannel?.type !== ChannelType.GuildVoice) {
    return "⚠️ เข้าห้องเสียงก่อน แล้วค่อยสั่ง `/tts join` ครับ";
  }
  if (!interaction.client.options.intents.has(GatewayIntentBits.MessageContent)) {
    return "❌ บอทยังอ่านข้อความในช่องไม่ได้ — เปิด Message Content Intent ใน Developer Portal แล้วรีสตาร์ทบอทก่อนครับ";
  }

  const me = await interaction.guild.members.fetchMe();
  const canSpeak = voiceChannel
    .permissionsFor(me)
    .has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak]);
  if (!canSpeak) return `🚫 บอทต้องมีสิทธิ์ View Channel, Connect และ Speak ใน <#${voiceChannel.id}>`;

  const textChannelId =
    interaction.options.getChannel("channel")?.id ??
    getTtsSettings(interaction.guildId).channelId ??
    interaction.channelId;
  const channelError = await readableChannelError(interaction, textChannelId);
  if (channelError) return channelError;

  await joinTts(voiceChannel);
  updateTtsSettings(interaction.guildId, { channelId: textChannelId, autoJoin: true });
  return `🔊 เข้าห้อง <#${voiceChannel.id}> แล้ว — พิมพ์ใน <#${textChannelId}> เดี๋ยวอ่านให้ครับ`;
}

export const ttsCommand: CommandDefinition = {
  data: new SlashCommandBuilder()
    .setName("tts")
    .setDescription("ให้บอทเข้าห้องเสียงแล้วอ่านข้อความในแชท")
    .addSubcommand((sub) =>
      sub
        .setName("join")
        .setDescription("เรียกบอทเข้าห้องเสียงที่คุณอยู่")
        .addChannelOption((option) =>
          option
            .setName("channel")
            .setDescription("ช่องที่จะให้อ่าน (ไม่ใส่ = ช่องที่ตั้งไว้ล่าสุด หรือช่องนี้)")
            .addChannelTypes(...READABLE_CHANNEL_TYPES),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("channel")
        .setDescription("เลือกช่องที่จะให้บอทอ่าน (พิมพ์ในช่องนั้นแล้วบอทเข้าห้องเสียงเอง)")
        .addChannelOption((option) =>
          option
            .setName("channel")
            .setDescription("ช่องที่จะให้อ่าน")
            .addChannelTypes(...READABLE_CHANNEL_TYPES)
            .setRequired(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("voice")
        .setDescription("เลือกเสียงที่ใช้อ่าน")
        .addStringOption((option) =>
          option
            .setName("voice")
            .setDescription("เสียงที่ต้องการ")
            .addChoices(...TTS_VOICES)
            .setRequired(true),
        ),
    )
    .addSubcommand((sub) => sub.setName("skip").setDescription("ข้ามข้อความที่กำลังอ่าน"))
    .addSubcommand((sub) =>
      sub.setName("kill").setDescription("หยุดพูดทันที และล้างข้อความที่รออ่านทั้งหมด"),
    )
    .addSubcommand((sub) => sub.setName("leave").setDescription("ให้บอทออกจากห้องเสียง และหยุดเข้าเองชั่วคราว")),

  execute: async (interaction) => {
    if (!interaction.inCachedGuild()) {
      await interaction.reply("⚠️ คำสั่งนี้ใช้ได้เฉพาะในเซิร์ฟเวอร์ครับ");
      return;
    }
    await interaction.deferReply();
    const { guildId } = interaction;
    const subcommand = interaction.options.getSubcommand();

    if (subcommand === "join") {
      await interaction.editReply(await join(interaction));
      return;
    }

    // ระหว่างบอทกำลังอ่านอยู่ ให้เฉพาะคนในห้องเสียงเดียวกันเป็นคนควบคุม
    const botVoiceId = interaction.guild.members.me?.voice.channelId;
    if (isTtsActive(guildId) && interaction.member.voice.channelId !== botVoiceId) {
      await interaction.editReply("⚠️ ต้องอยู่ห้องเสียงเดียวกับบอทถึงจะสั่งได้ครับ");
      return;
    }

    let reply = "";
    if (subcommand === "channel") {
      const channelId = interaction.options.getChannel("channel", true).id;
      const channelError = await readableChannelError(interaction, channelId);
      if (!channelError) updateTtsSettings(guildId, { channelId, autoJoin: true });
      reply =
        channelError ??
        `✅ จะอ่านข้อความจาก <#${channelId}>${isTtsActive(guildId) ? "" : " — เข้าห้องเสียงแล้วพิมพ์ในช่องนั้นได้เลย เดี๋ยวบอทตามเข้าไปเอง"}`;
    } else if (subcommand === "voice") {
      const voice = interaction.options.getString("voice", true);
      updateTtsSettings(guildId, { voice });
      reply = `✅ เปลี่ยนเป็นเสียง${TTS_VOICES.find((v) => v.value === voice)?.name ?? voice} แล้ว`;
    } else if (subcommand === "skip") {
      reply = skipTts(guildId) ? "⏭️ ข้ามแล้ว" : "ไม่มีข้อความที่กำลังอ่านอยู่ครับ";
    } else if (subcommand === "kill") {
      reply = killTts(guildId) ? "🛑 หยุดพูดและล้างคิวแล้ว" : "ไม่มีข้อความที่กำลังอ่านอยู่ครับ";
    } else {
      updateTtsSettings(guildId, { autoJoin: false });
      reply = `${leaveTts(guildId) ? "👋 ออกจากห้องเสียงแล้ว" : "👋 ปิดการเข้าห้องอัตโนมัติแล้ว"} — จะไม่เข้าเองจนกว่าจะสั่ง \`/tts join\` หรือ \`/tts channel\``;
    }
    await interaction.editReply(reply);
  },
};
