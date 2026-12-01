/** ตัดข้อความยาวเกินลิมิต 2000 ตัวอักษรของ Discord ออกเป็นหลายข้อความ */
export function splitText(text: string, maxLength = 1900): string[] {
  const chunks: string[] = [];
  let rest = text.trim();

  while (rest.length > maxLength) {
    let cut = rest.lastIndexOf(" ", maxLength);
    if (cut < Math.floor(maxLength * 0.5)) {
      cut = maxLength;
    }
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }

  if (rest.length > 0) {
    chunks.push(rest);
  }

  return chunks.length > 0 ? chunks : ["(ไม่มีข้อความ)"];
}

/** ลบ tag @บอท ออกจากข้อความ */
export function removeMention(text: string, userId: string): string {
  return text.replace(new RegExp(`<@!?${userId}>`, "g"), "").trim();
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
