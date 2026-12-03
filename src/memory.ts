import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

const MAX_TURN_CHARS = 3500;
const SAVE_DEBOUNCE_MS = 800;

/** เก็บประวัติการสนทนาแยกตาม channel (คีย์คือ channel id) */
const histories = new Map<string, ChatTurn[]>();

let persistenceDisabled = !config.memoryFile;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let loadedFromDisk = false;

function ensureLoaded(): void {
  if (loadedFromDisk) return;
  loadedFromDisk = true;
  if (persistenceDisabled || !config.memoryFile) return;

  try {
    if (!existsSync(config.memoryFile)) return;
    const raw = readFileSync(config.memoryFile, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return;

    for (const [key, value] of Object.entries(parsed)) {
      if (!Array.isArray(value)) continue;
      const valid = value.filter(
        (item): item is ChatTurn =>
          Boolean(item) &&
          typeof item === "object" &&
          ((item as ChatTurn).role === "user" || (item as ChatTurn).role === "assistant") &&
          typeof (item as ChatTurn).content === "string",
      );
      if (valid.length > 0) {
        histories.set(key, trimTurns(valid));
      }
    }
  } catch (error) {
    console.warn("โหลดประวัติความจำจากไฟล์ไม่สำเร็จ (ใช้หน่วยความจำแทน):", error);
  }
}

function trimTurns(turns: ChatTurn[]): ChatTurn[] {
  const list = turns.slice(-config.maxHistory);
  let totalChars = list.reduce((sum, item) => sum + item.content.length, 0);

  // ตัดบทสนทนาเก่าสุดออกถ้ายาวเกินงบตัวอักษร เพื่อไม่ให้ LLM ช้าหรือเกิน context limit
  while (list.length > 2 && totalChars > config.maxHistoryChars) {
    const removed = list.shift();
    if (removed) {
      totalChars -= removed.content.length;
    }
  }
  return list;
}

function scheduleSave(): void {
  if (persistenceDisabled || !config.memoryFile) return;
  if (saveTimer) {
    clearTimeout(saveTimer);
  }
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void flushToDisk();
  }, SAVE_DEBOUNCE_MS);
  saveTimer.unref?.();
}

async function flushToDisk(): Promise<void> {
  if (persistenceDisabled || !config.memoryFile) return;
  try {
    const dir = path.dirname(config.memoryFile);
    await mkdir(dir, { recursive: true });
    const data: Record<string, ChatTurn[]> = {};
    for (const [key, turns] of histories.entries()) {
      if (turns.length > 0) data[key] = turns;
    }
    const tempFile = `${config.memoryFile}.tmp`;
    await writeFile(tempFile, JSON.stringify(data), "utf8");
    await rename(tempFile, config.memoryFile);
  } catch (error) {
    // ถ้าระบบไฟล์เป็น read-only (เช่น container บางแบบ) ให้ปิดการเขียนไฟล์เงียบ ๆ
    persistenceDisabled = true;
    console.warn("บันทึกความจำลงดิสก์ไม่ได้ — เปลี่ยนเป็นเก็บเฉพาะใน RAM:", error);
  }
}

export function getHistory(key: string): ChatTurn[] {
  ensureLoaded();
  return histories.get(key) ?? [];
}

export function hasHistory(key: string): boolean {
  ensureLoaded();
  return (histories.get(key)?.length ?? 0) > 0;
}

export function seedHistory(key: string, turns: ChatTurn[]): void {
  ensureLoaded();
  if (hasHistory(key) || turns.length === 0) return;
  const sanitized = turns
    .filter((t) => t.content.trim().length > 0)
    .map((t) => ({
      role: t.role,
      content:
        t.content.length > MAX_TURN_CHARS
          ? `${t.content.slice(0, MAX_TURN_CHARS)}...`
          : t.content,
    }));
  if (sanitized.length === 0) return;
  histories.set(key, trimTurns(sanitized));
  scheduleSave();
}

export function addTurn(key: string, turn: ChatTurn): void {
  ensureLoaded();
  const content =
    turn.content.length > MAX_TURN_CHARS
      ? `${turn.content.slice(0, MAX_TURN_CHARS)}...`
      : turn.content;
  const list = [...(histories.get(key) ?? []), { role: turn.role, content }];
  histories.set(key, trimTurns(list));
  scheduleSave();
}

export function clearHistory(key: string): void {
  ensureLoaded();
  histories.delete(key);
  scheduleSave();
}

export function clearAllHistories(): void {
  ensureLoaded();
  histories.clear();
  scheduleSave();
}

export function getMemoryStats(): { channels: number; turns: number; persisted: boolean } {
  ensureLoaded();
  let turns = 0;
  for (const list of histories.values()) {
    turns += list.length;
  }
  return {
    channels: histories.size,
    turns,
    persisted: !persistenceDisabled && Boolean(config.memoryFile),
  };
}
