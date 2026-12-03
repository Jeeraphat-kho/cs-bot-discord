/**
 * ตัดข้อความยาวเกินลิมิต 2000 ตัวอักษรของ Discord ออกเป็นหลายข้อความ
 * โดยเลือกตัดที่ย่อหน้า/บรรทัดก่อน และปิด-เปิด fenced code block (```lang) ให้อัตโนมัติ
 */
export function splitText(text: string, maxLength = 1900): string[] {
  const chunks: string[] = [];
  let rest = text.trim();

  while (rest.length > maxLength) {
    // เผื่อพื้นที่ไว้ปิด ``` กรณีต้องแบ่งกลาง code block
    const reserve = 12;
    const limit = Math.max(200, maxLength - reserve);
    const window = rest.slice(0, limit);

    let cut = window.lastIndexOf("\n\n");
    if (cut < Math.floor(limit * 0.45)) {
      cut = window.lastIndexOf("\n");
    }
    if (cut < Math.floor(limit * 0.45)) {
      cut = window.lastIndexOf(" ");
    }
    if (cut < Math.floor(limit * 0.35)) {
      cut = limit;
    }

    let chunk = rest.slice(0, cut).trimEnd();
    rest = rest.slice(cut).trimStart();

    // ตรวจสอบว่า code block เปิดค้างอยู่หรือไม่ ถ้าใช่ให้ปิดท้าย chunk นี้และเปิดใหม่ใน chunk ถัดไป
    const openFence = findUnclosedFence(chunk);
    if (openFence !== null) {
      chunk = `${chunk}\n\`\`\``;
      rest = `\`\`\`${openFence}\n${rest}`;
    }

    if (chunk.length > 0) {
      chunks.push(chunk);
    }
  }

  if (rest.length > 0) {
    chunks.push(rest);
  }

  return chunks.length > 0 ? chunks : ["(ไม่มีข้อความ)"];
}

/** หา fence code block ที่เปิดค้างไว้ (คืนค่าภาษาหลัง ``` หรือ null ถ้าปิดครบแล้ว) */
function findUnclosedFence(text: string): string | null {
  let openLang: string | null = null;
  const lines = text.split("\n");
  for (const line of lines) {
    const match = line.match(/^\s*```([^\s`]*)/);
    if (!match) continue;
    if (openLang === null) {
      openLang = match[1] ?? "";
    } else {
      openLang = null;
    }
  }
  return openLang;
}

/**
 * ลบแท็กความคิดของ reasoning model เช่น <think>...</think>
 * @param stripUnclosed true = ลบ <think> ที่ยังไม่ปิดด้วย (ใช้ตอนกำลัง stream)
 */
export function stripThinkingTags(text: string, stripUnclosed = false): string {
  let cleaned = text.replace(/<think>[\s\S]*?<\/think>/gi, "");
  if (stripUnclosed) {
    cleaned = cleaned.replace(/<think>[\s\S]*$/gi, "");
  }
  return cleaned.trim();
}

/** ตรวจสอบว่ากำลังอยู่ในช่วง <think>...</think> ที่ยังไม่ปิดหรือไม่ */
export function hasPendingThinkBlock(text: string): boolean {
  const lastOpen = text.toLowerCase().lastIndexOf("<think>");
  if (lastOpen === -1) return false;
  const lastClose = text.toLowerCase().lastIndexOf("</think>");
  return lastClose < lastOpen;
}

/** ลบ tag @บอท ออกจากข้อความ */
export function removeMention(text: string, userId: string): string {
  return text.replace(new RegExp(`<@!?${userId}>`, "g"), "").trim();
}

export interface ChannelLike {
  name?: string | null;
  parent?: {
    id: string;
    name?: string | null;
  } | null;
}

/**
 * ตรวจสอบว่าช่องนี้อยู่ในรายการที่อนุญาตให้บอทตอบได้หรือไม่
 * ถ้าไม่ได้ตั้ง ALLOWED_CHANNELS = ทุกช่อง
 * รองรับทั้ง channel ID, ชื่อช่อง และ thread ที่อยู่ใต้ช่องที่อนุญาต
 */
export function isAllowedChannelFor(
  allowedChannels: string[],
  channelId: string,
  channel: object | null | undefined,
): boolean {
  if (allowedChannels.length === 0) return true;
  if (!channel) return false;
  if (allowedChannels.includes(channelId)) return true;

  const ch = channel as ChannelLike;
  const names: string[] = [];
  if ("name" in ch && typeof ch.name === "string") {
    names.push(ch.name);
  }

  const parent = "parent" in ch ? ch.parent : undefined;
  if (parent) {
    if (allowedChannels.includes(parent.id)) return true;
    if (typeof parent.name === "string") names.push(parent.name);
  }

  return names.some((name) => allowedChannels.includes(name));
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
