import "dotenv/config";

const DEFAULT_SYSTEM_PROMPT = [
  "คุณคือผู้ช่วย AI อัจฉริยะในเซิร์ฟเวอร์ Discord ของชุมชนนักศึกษาวิทยาการคอมพิวเตอร์",
  "ตอบเป็นภาษาไทยเป็นหลักและใช้ภาษาเดียวกับผู้ใช้ เป็นกันเอง กระชับ ตรงประเด็น และเข้าใจง่าย",
  "ปรับความยาวตามบริบท: ถ้าคุยเล่นหรือถามสั้น ๆ ให้ตอบกระชับ 1-4 ประโยค; ถ้าถามเรื่องเขียนโค้ด ดีบัก อัลกอริทึม หรือวิชาการ ให้อธิบายเป็นขั้นตอน พร้อมโค้ดตัวอย่างใน code block ที่ถูกต้อง",
  "ข้อความในประวัติอาจมีชื่อผู้ใช้ขึ้นต้นเป็น [ชื่อ] เพื่อแยกผู้พูดหลายคนในห้องเดียวกัน ให้ตอบให้ตรงบริบท",
  "หากไม่แน่ใจหรือไม่มีข้อมูลล่าสุดให้บอกตรง ๆ ห้ามแต่งข้อมูลหรือลิงก์ขึ้นมาเอง และห้ามเปิดเผยข้อมูลส่วนตัวของผู้ใช้",
].join(" ");

function read(name: string, fallback = ""): string {
  const value = process.env[name];
  return value && value.trim() ? value.trim() : fallback;
}

function readNumber(name: string, fallback: number): number {
  const parsed = Number(read(name));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function readFloatRange(name: string, fallback: number, min: number, max: number): number {
  const raw = read(name);
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

export const config = {
  token: read("DISCORD_TOKEN"),
  clientId: read("DISCORD_CLIENT_ID"),
  guildId: read("DISCORD_GUILD_ID"),
  openAiApiKey: read("OPENAI_API_KEY", "ollama"),
  openAiBaseUrl: read("OPENAI_BASE_URL"),
  model: read("OPENAI_MODEL", "gpt-4o-mini"),
  // reasoning model บางตัว (เช่น minimax-m3.1-flash) ใช้โทเคนกับการ "คิด" ก่อนตอบ
  // ถ้าตั้งค่าไว้ต่ำเกินไปจะได้ content = null ต้องให้พอสำหรับ reasoning ด้วย
  minResponseTokens: readNumber("MIN_RESPONSE_TOKENS", 2000),
  prefix: read("PREFIX", "!"),
  // ข้อความสถานะที่แสดงใต้ชื่อบอท
  botActivity: read("BOT_ACTIVITY", "กำลังออนไลน์ที่ Jeeraphat Server"),
  systemPrompt: read("SYSTEM_PROMPT", DEFAULT_SYSTEM_PROMPT),
  maxHistory: readNumber("MAX_HISTORY", 12),
  maxHistoryChars: readNumber("MAX_HISTORY_CHARS", 16000),
  cooldownMs: readNumber("COOLDOWN_MS", 1200),
  maxTokens: readNumber("MAX_TOKENS", 2000),
  temperature: readFloatRange("TEMPERATURE", 0.6, 0, 2),
  llmTimeoutMs: readNumber("LLM_TIMEOUT_MS", 45000),
  streamReplies: read("STREAM_REPLIES", "true").toLowerCase() !== "false",
  memoryFile: (() => {
    const val = read("MEMORY_FILE", "data/memory.json");
    return val.toLowerCase() === "false" || val.toLowerCase() === "none" ? "" : val;
  })(),
  // ต้องเปิด Message Content Intent ใน Discord Developer Portal ด้วย
  // ถ้าปิดไว้ บอทจะเข้าโหมด slash-command only อัตโนมัติ (ไม่ crash)
  messageContentIntent: read("MESSAGE_CONTENT_INTENT", "true").toLowerCase() !== "false",
  // ช่องที่อนุญาตให้บอทตอบได้ (คั่นด้วย , ) — เว้นว่าง = ทุกช่อง
  // รองรับทั้งชื่อช่อง ("ai") และ channel ID
  allowedChannels: read("ALLOWED_CHANNELS")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  // ช่องสำหรับส่งการแจ้งเตือนอัตโนมัติ (ถ้าไม่ตั้ง จะใช้ช่องแรกใน ALLOWED_CHANNELS)
  reminderChannelId: read("REMINDER_CHANNEL_ID", "1574033074830843914"),
  // port สำหรับ health check ของแพลตฟอร์มคลาวด์ (ตั้งเป็น 0 = ปิด)
  healthPort: (() => {
    const parsed = Number(read("HEALTH_PORT", "3000"));
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 3000;
  })(),
};

export function validateConfig(): void {
  const missing: string[] = [];
  if (!config.token) missing.push("DISCORD_TOKEN");
  if (!config.clientId) missing.push("DISCORD_CLIENT_ID");
  if (missing.length > 0) {
    throw new Error(
      `ไม่พบค่าในไฟล์ .env: ${missing.join(", ")} (ดูตัวอย่างได้ที่ .env.example)`,
    );
  }
}
