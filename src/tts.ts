import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { dirname } from "node:path";
import { Readable } from "node:stream";
import {
  AudioPlayerStatus,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
  type AudioResource,
  type VoiceConnection,
} from "@discordjs/voice";
import { ChannelType, type Guild, type Message, type VoiceChannel } from "discord.js";
import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";
import { synthesizeGoogle } from "./google-tts.js";
import { runExclusive } from "./queue.js";

const GOOGLE_VOICE = "google-th";

export const TTS_VOICES = [
  { name: "ผู้หญิง (Google Translate)", value: GOOGLE_VOICE },
  { name: "ผู้ชาย (Niwat)", value: "th-TH-NiwatNeural" },
  { name: "ผู้หญิง (Ava, หลายภาษา)", value: "en-US-AvaMultilingualNeural" },
] as const;

const DEFAULT_VOICE: string = TTS_VOICES[0].value;
const SETTINGS_FILE = "data/tts.json";
const MAX_SPEECH_CHARS = 500;
const MAX_QUEUE = 20;
const EMPTY_ROOM_LEAVE_MS = 60_000;

// ---------- การตั้งค่าแยกตามเซิร์ฟเวอร์ ----------

interface TtsSettings {
  /** ช่องข้อความที่ให้บอทอ่าน */
  channelId?: string;
  voice?: string;
  /** false = ถูกสั่ง /tts leave ไว้ ยังไม่ต้องเข้าห้องเองจนกว่าจะเรียกใหม่ */
  autoJoin?: boolean;
}

let settings: Record<string, TtsSettings> | null = null;

function loadSettings(): Record<string, TtsSettings> {
  if (settings) return settings;
  try {
    const parsed: unknown = JSON.parse(readFileSync(SETTINGS_FILE, "utf8"));
    settings =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, TtsSettings>)
        : {};
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn("โหลดการตั้งค่า TTS ไม่สำเร็จ (ใช้ค่าเริ่มต้นแทน):", error);
    }
    settings = {};
  }
  return settings;
}

export function getTtsSettings(guildId: string): TtsSettings {
  return loadSettings()[guildId] ?? {};
}

export function updateTtsSettings(guildId: string, patch: TtsSettings): void {
  const all = loadSettings();
  all[guildId] = { ...all[guildId], ...patch };
  try {
    mkdirSync(dirname(SETTINGS_FILE), { recursive: true });
    writeFileSync(SETTINGS_FILE, JSON.stringify(all, null, 2), "utf8");
  } catch (error) {
    console.warn("บันทึกการตั้งค่า TTS ลงดิสก์ไม่ได้ (จะหายเมื่อรีสตาร์ท):", error);
  }
}

// ---------- แปลงข้อความเป็นเสียง ----------

/** แปลงข้อความ Discord ให้เหมาะกับการอ่านออกเสียง — คืนค่าว่างถ้าไม่มีอะไรให้อ่าน */
export function cleanForSpeech(text: string): string {
  const cleaned = text
    .replace(/```[\s\S]*?```/g, " โค้ด ")
    .replace(/\|\|[\s\S]*?\|\|/g, " สปอยล์ ")
    .replace(/https?:\/\/\S+/gi, " ลิงก์ ")
    .replace(/<a?:\w+:\d+>/g, " ") // custom emoji
    .replace(/<t:-?\d+(?::\w)?>/g, " ")
    .replace(/[\p{Extended_Pictographic}\u200b\u200d\ufe0f]/gu, " ")
    .replace(/[*_~`]+/g, " ")
    .replace(/[\p{Cc}\p{Cs}]/gu, " ") // อักขระที่ใช้ใน XML ไม่ได้
    .replace(/\s+/g, " ")
    .trim();

  if (!/[\p{L}\p{N}]/u.test(cleaned)) return "";
  const chars = [...cleaned];
  return chars.length > MAX_SPEECH_CHARS
    ? `${chars.slice(0, MAX_SPEECH_CHARS).join("")} และอื่นๆ`
    : cleaned;
}

export function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

interface SpeechItem {
  text: string;
  voice: string;
  onError?: () => void;
}

/** คิวอ่านข้อความทีละข้อความตามลำดับ */
export class Speaker {
  readonly player = createAudioPlayer();
  private readonly queue: SpeechItem[] = [];
  private tts: MsEdgeTTS | null = null;
  private running = false;
  private closed = false;
  private skipCount = 0;

  constructor() {
    this.player.on("error", (error) => console.error("เล่นเสียง TTS ไม่สำเร็จ:", error));
  }

  /** คืนค่า false ถ้าคิวเต็ม */
  enqueue(item: SpeechItem): boolean {
    if (this.closed || this.queue.length >= MAX_QUEUE) return false;
    this.queue.push(item);
    void this.run();
    return true;
  }

  /** ข้ามข้อความที่กำลังอ่าน */
  skip(): boolean {
    if (!this.running) return false;
    this.skipCount++;
    this.player.stop(true);
    return true;
  }

  /** หยุดข้อความที่กำลังอ่านและล้างคิวที่รออยู่ทั้งหมด (ข้อความใหม่หลังจากนี้ยังอ่านตามปกติ) */
  kill(): boolean {
    this.queue.length = 0;
    return this.skip();
  }

  close(): void {
    this.closed = true;
    this.queue.length = 0;
    this.player.stop(true);
    this.tts?.close();
    this.tts = null;
  }

  private async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      let item: SpeechItem | undefined;
      while (!this.closed && (item = this.queue.shift())) {
        const skipCount = this.skipCount;
        try {
          const resource = await this.synthesize(item);
          if (this.closed || skipCount !== this.skipCount) continue;

          this.player.play(resource);
          await once(this.player, AudioPlayerStatus.Idle);
        } catch (error) {
          if (this.closed) return;
          console.error("อ่านข้อความ TTS ไม่สำเร็จ:", error);
          item.onError?.();
        }
      }
    } finally {
      this.running = false;
    }
  }

  private async synthesize(item: SpeechItem): Promise<AudioResource> {
    if (item.voice === GOOGLE_VOICE) {
      const frames = await synthesizeGoogle(item.text);
      return createAudioResource(Readable.from(frames), { inputType: StreamType.Raw });
    }
    // เสียงเป็น Opus เฟรมละ 20ms อยู่แล้ว ส่งเข้า Discord ได้ตรง ๆ ไม่ต้องใช้ ffmpeg
    const audio = await this.synthesizeEdge(item);
    return createAudioResource(Readable.from([audio]), { inputType: StreamType.WebmOpus });
  }

  private async synthesizeEdge(item: SpeechItem): Promise<Buffer> {
    for (let attempt = 1; ; attempt++) {
      // ใช้ connection เดิมซ้ำเพื่อให้อ่านได้เร็วขึ้น ถ้าหลุดจะต่อใหม่ให้อีกครั้ง
      const tts = (this.tts ??= new MsEdgeTTS({
        connectionTimeoutMs: 8000,
        synthesisTimeoutMs: 10_000,
      }));
      try {
        await tts.setMetadata(item.voice, OUTPUT_FORMAT.WEBM_24KHZ_16BIT_MONO_OPUS);
        if (this.closed) throw new Error("ปิด TTS แล้ว");
        const chunks: Buffer[] = [];
        for await (const chunk of tts.toStream(escapeXml(item.text)).audioStream) {
          chunks.push(chunk as Buffer);
        }
        if (chunks.length === 0) throw new Error("บริการ TTS ไม่ได้ส่งเสียงกลับมา");
        return Buffer.concat(chunks);
      } catch (error) {
        tts.close();
        if (this.tts === tts) this.tts = null;
        if (this.closed || attempt >= 2) throw error;
      }
    }
  }
}

// ---------- การเชื่อมต่อห้องเสียง ----------

interface TtsSession {
  connection: VoiceConnection;
  speaker: Speaker;
  emptyTimer: NodeJS.Timeout | null;
}

const sessions = new Map<string, TtsSession>();

export function isTtsActive(guildId: string): boolean {
  return sessions.has(guildId);
}

/** onlyIfIdle = ถ้าบอทอยู่ในห้องเสียงอื่นแล้ว ไม่ต้องย้ายตาม */
export function joinTts(channel: VoiceChannel, onlyIfIdle = false): Promise<void> {
  const guild = channel.guild;
  return runExclusive(`tts:${guild.id}`, async () => {
    if (sessions.has(guild.id)) {
      if (onlyIfIdle) return;
      if (guild.members.me?.voice.channelId === channel.id) return;
      leaveTts(guild.id);
    }

    const connection = joinVoiceChannel({
      guildId: guild.id,
      channelId: channel.id,
      adapterCreator: guild.voiceAdapterCreator,
      selfDeaf: true,
      selfMute: false,
    });
    connection.on("error", (error) => console.error("การเชื่อมต่อห้องเสียงผิดพลาด:", error));

    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 15_000);
    } catch {
      if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
      throw new Error("เชื่อมต่อห้องเสียงไม่สำเร็จ ลองใหม่อีกครั้ง");
    }

    const session: TtsSession = { connection, speaker: new Speaker(), emptyTimer: null };
    sessions.set(guild.id, session);
    connection.subscribe(session.speaker.player);

    connection.on(VoiceConnectionStatus.Disconnected, () => {
      // ถูกย้ายห้องหรือเน็ตสะดุดจะต่อกลับเองภายในไม่กี่วินาที ถ้าไม่กลับ = ถูกเตะออก
      Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, 5000),
        entersState(connection, VoiceConnectionStatus.Connecting, 5000),
      ]).catch(() => {
        if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
      });
    });
    connection.on(VoiceConnectionStatus.Destroyed, () => {
      if (session.emptyTimer) clearTimeout(session.emptyTimer);
      session.speaker.close();
      if (sessions.get(guild.id) === session) sessions.delete(guild.id);
    });

    handleVoiceStateUpdate(guild);
  });
}

export function leaveTts(guildId: string): boolean {
  const session = sessions.get(guildId);
  if (!session) return false;
  session.connection.destroy();
  return true;
}

export function skipTts(guildId: string): boolean {
  return sessions.get(guildId)?.speaker.skip() ?? false;
}

export function killTts(guildId: string): boolean {
  return sessions.get(guildId)?.speaker.kill() ?? false;
}

/** ออกจากห้องเสียงเองเมื่อไม่เหลือคนอยู่ในห้องครบ 1 นาที */
export function handleVoiceStateUpdate(guild: Guild): void {
  const session = sessions.get(guild.id);
  if (!session) return;

  const channelId = guild.members.me?.voice.channelId;
  const hasHumans = guild.voiceStates.cache.some(
    (state) => state.channelId === channelId && !state.member?.user.bot,
  );

  if (hasHumans) {
    if (session.emptyTimer) clearTimeout(session.emptyTimer);
    session.emptyTimer = null;
  } else {
    session.emptyTimer ??= setTimeout(() => {
      if (sessions.get(guild.id) === session) leaveTts(guild.id);
    }, EMPTY_ROOM_LEAVE_MS);
  }
}

/** การเข้าห้องอัตโนมัติที่กำลังทำอยู่ — ข้อความที่มาระหว่างนั้นใช้ผลร่วมกัน */
const pendingJoins = new Map<string, Promise<void>>();

function autoJoin(channel: VoiceChannel): Promise<void> {
  const guildId = channel.guild.id;
  let pending = pendingJoins.get(guildId);
  if (!pending) {
    pending = joinTts(channel, true).finally(() => pendingJoins.delete(guildId));
    pendingJoins.set(guildId, pending);
  }
  return pending;
}

/** อ่านข้อความจากช่องที่ตั้งไว้ ถ้าบอทยังไม่อยู่ในห้องเสียงจะเข้าห้องที่ผู้พิมพ์อยู่ให้เอง */
export async function speakMessage(message: Message<true>): Promise<void> {
  const { channelId, voice, autoJoin: autoJoinEnabled } = getTtsSettings(message.guildId);
  if (message.channelId !== channelId) return;

  const text = cleanForSpeech(message.cleanContent);
  if (!text) return;

  const warn = () => void message.react("⚠️").catch(() => undefined);

  if (!sessions.has(message.guildId)) {
    if (autoJoinEnabled === false) return;
    const voiceChannel = message.member?.voice.channel;
    if (voiceChannel?.type !== ChannelType.GuildVoice) return; // ผู้พิมพ์ไม่ได้อยู่ในห้องเสียง
    if (!voiceChannel.joinable || !voiceChannel.speakable) {
      console.warn(`เข้าห้องเสียง ${voiceChannel.name} ไม่ได้: ไม่มีสิทธิ์ Connect/Speak หรือห้องเต็ม`);
      warn();
      return;
    }
    try {
      await autoJoin(voiceChannel);
    } catch (error) {
      console.error("เข้าห้องเสียงอัตโนมัติไม่สำเร็จ:", error);
      warn();
      return;
    }
  }

  const session = sessions.get(message.guildId);
  if (!session) return;
  const queued = session.speaker.enqueue({ text, voice: voice ?? DEFAULT_VOICE, onError: warn });
  if (!queued) warn();
}
