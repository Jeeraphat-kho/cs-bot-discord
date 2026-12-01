import "dotenv/config";

const DEFAULT_SYSTEM_PROMPT = [
  "คุณคือผู้ช่วย AI ในเซิร์ฟเวอร์ Discord ของชุมชนนักศึกษาคอมพิวเตอร์",
  "ตอบเป็นภาษาไทยเป็นหลักและใช้ภาษาเดียวกับผู้ใช้",
  "เป็นกันเอง สนุก ๆ เตรียมใจช่วยเหลือ ตอบกระชับไม่เกิน 3-5 ประโยค",
  "ใช้อีโมจิได้ตามความเหมาะสม และห้ามเปิดเผยข้อมูลส่วนตัวของผู้ใช้",
].join(" ");

function read(name: string, fallback = ""): string {
  const value = process.env[name];
  return value && value.trim() ? value.trim() : fallback;
}

function readNumber(name: string, fallback: number): number {
  const parsed = Number(read(name));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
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
  minResponseTokens: readNumber("MIN_RESPONSE_TOKENS", 1200),
  prefix: read("PREFIX", "!"),
  systemPrompt: read("SYSTEM_PROMPT", DEFAULT_SYSTEM_PROMPT),
  maxHistory: readNumber("MAX_HISTORY", 12),
  cooldownMs: readNumber("COOLDOWN_MS", 1200),
  maxTokens: readNumber("MAX_TOKENS", 800),
  // ต้องเปิด Message Content Intent ใน Discord Developer Portal ด้วย
  // ถ้าปิดไว้ บอทจะเข้าโหมด slash-command only อัตโนมัติ (ไม่ crash)
  messageContentIntent: read("MESSAGE_CONTENT_INTENT", "true").toLowerCase() !== "false",
  // ช่องที่อนุญาตให้บอทตอบได้ (คั่นด้วย , ) — เว้นว่าง = ทุกช่อง
  // รองรับทั้งชื่อช่อง ("ai") และ channel ID
  allowedChannels: read("ALLOWED_CHANNELS")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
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
