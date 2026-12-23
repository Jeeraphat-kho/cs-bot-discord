import { MPEGDecoder } from "mpg123-decoder";

/** Google รับข้อความได้ไม่เกิน 200 ตัวอักษรต่อครั้ง */
const MAX_CHUNK_CHARS = 200;
const REQUEST_TIMEOUT_MS = 10_000;
const DISCORD_SAMPLE_RATE = 48_000;
/** 20ms ของ PCM 16-bit stereo 48kHz */
const FRAME_BYTES = 3840;

const thaiWords = new Intl.Segmenter("th", { granularity: "word" });

/** แบ่งข้อความตามขอบเขตคำ (ภาษาไทยไม่มีเว้นวรรคระหว่างคำ) */
export function splitForGoogle(text: string, maxLength = MAX_CHUNK_CHARS): string[] {
  const chunks: string[] = [];
  let current = "";
  for (const { segment } of thaiWords.segment(text)) {
    // คำเดียวที่ยาวเกินลิมิต เช่น "aaaa..." ต้องหั่นตรง ๆ
    for (let i = 0; i < segment.length; i += maxLength) {
      const part = segment.slice(i, i + maxLength);
      if (current.length + part.length > maxLength) {
        chunks.push(current);
        current = "";
      }
      current += part;
    }
  }
  chunks.push(current);
  return chunks.map((chunk) => chunk.trim()).filter(Boolean);
}

async function fetchMp3(text: string): Promise<Uint8Array> {
  const url = new URL("https://translate.google.com/translate_tts");
  url.search = new URLSearchParams({ ie: "UTF-8", client: "tw-ob", tl: "th", q: text }).toString();
  const response = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`Google TTS ตอบกลับ HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

/** แปลงเสียง mono เป็น PCM 16-bit stereo 48kHz ตามที่ Discord ต้องการ */
export function toDiscordPcm(mono: Float32Array, sampleRate: number): Buffer {
  const length = Math.floor((mono.length * DISCORD_SAMPLE_RATE) / sampleRate);
  const pcm = Buffer.alloc(Math.ceil((length * 4) / FRAME_BYTES) * FRAME_BYTES);
  for (let i = 0; i < length; i++) {
    const position = (i * sampleRate) / DISCORD_SAMPLE_RATE;
    const index = Math.floor(position);
    const a = mono[index] ?? 0;
    const b = mono[index + 1] ?? a;
    const value = a + (b - a) * (position - index);
    const sample = Math.round(Math.max(-1, Math.min(1, value)) * 32767);
    pcm.writeInt16LE(sample, i * 4);
    pcm.writeInt16LE(sample, i * 4 + 2);
  }
  return pcm;
}

/** สร้างเสียงแบบ Google Translate คืนค่าเป็นเฟรม PCM ละ 20ms */
export async function synthesizeGoogle(text: string): Promise<Buffer[]> {
  const mp3s = await Promise.all(splitForGoogle(text).map(fetchMp3));
  const decoder = new MPEGDecoder();
  await decoder.ready;
  try {
    const frames: Buffer[] = [];
    for (const mp3 of mp3s) {
      const { channelData, sampleRate } = decoder.decode(mp3);
      const mono = channelData[0];
      if (!mono?.length) throw new Error("ถอดรหัสเสียงจาก Google TTS ไม่สำเร็จ");
      const pcm = toDiscordPcm(mono, sampleRate);
      for (let i = 0; i < pcm.length; i += FRAME_BYTES) frames.push(pcm.subarray(i, i + FRAME_BYTES));
      await decoder.reset();
    }
    return frames;
  } finally {
    decoder.free();
  }
}
