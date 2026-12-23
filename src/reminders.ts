import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Client, TextBasedChannel } from "discord.js";
import { config } from "./config.js";

export interface HomeworkReminder {
  id: string;
  course: string;
  week: number;
  day: number;
  month: string;
  monthNumber: number;
  year: number;
  notifyHour: number;
  notifyMinute: number;
}

export const HOMEWORK_REMINDERS: HomeworkReminder[] = [
  { id: "204115-w3", course: "204115", week: 3, day: 10, month: "Dec", monthNumber: 12, year: 2026, notifyHour: 19, notifyMinute: 0 },
  { id: "204115-w4", course: "204115", week: 4, day: 17, month: "Dec", monthNumber: 12, year: 2026, notifyHour: 19, notifyMinute: 0 },
  { id: "204115-w5", course: "204115", week: 5, day: 24, month: "Dec", monthNumber: 12, year: 2026, notifyHour: 19, notifyMinute: 0 },
  { id: "204115-w6", course: "204115", week: 6, day: 31, month: "Dec", monthNumber: 12, year: 2026, notifyHour: 19, notifyMinute: 0 },
  { id: "204115-w7", course: "204115", week: 7, day: 7, month: "Jan", monthNumber: 1, year: 2027, notifyHour: 19, notifyMinute: 0 },
  { id: "204115-w8", course: "204115", week: 8, day: 4, month: "Feb", monthNumber: 2, year: 2027, notifyHour: 19, notifyMinute: 0 },
  { id: "204115-w9", course: "204115", week: 9, day: 11, month: "Feb", monthNumber: 2, year: 2027, notifyHour: 19, notifyMinute: 0 },
  { id: "204115-w10", course: "204115", week: 10, day: 18, month: "Feb", monthNumber: 2, year: 2027, notifyHour: 19, notifyMinute: 0 },
  { id: "204115-w11", course: "204115", week: 11, day: 25, month: "Feb", monthNumber: 2, year: 2027, notifyHour: 19, notifyMinute: 0 },
  { id: "204115-w12", course: "204115", week: 12, day: 4, month: "Mar", monthNumber: 3, year: 2027, notifyHour: 19, notifyMinute: 0 },
  { id: "204115-w13", course: "204115", week: 13, day: 11, month: "Mar", monthNumber: 3, year: 2027, notifyHour: 19, notifyMinute: 0 },
  { id: "204115-w14", course: "204115", week: 14, day: 18, month: "Mar", monthNumber: 3, year: 2027, notifyHour: 19, notifyMinute: 0 },
];

const SENT_FILE = "data/reminders-sent.json";
const CHECK_INTERVAL_MS = 60_000;

export function formatReminderMessage(item: HomeworkReminder): string {
  return `📢 แจ้งเตือน: การบ้านวิชา ${item.course} Week ${item.week} ครบกำหนดส่งคืนนี้ ${item.day} ${item.month} ${item.year} เวลา 23:59 น.`;
}

export function getBangkokParts(now = new Date()): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
} {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Bangkok",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    hour12: false,
  }).formatToParts(now);

  const get = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((p) => p.type === type)?.value ?? 0);

  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour") === 24 ? 0 : get("hour"),
    minute: get("minute"),
  };
}

function loadSentIds(): Set<string> {
  try {
    if (!existsSync(SENT_FILE)) return new Set();
    const raw = JSON.parse(readFileSync(SENT_FILE, "utf8"));
    return Array.isArray(raw) ? new Set(raw.filter((x) => typeof x === "string")) : new Set();
  } catch {
    return new Set();
  }
}

function saveSentIds(sent: Set<string>): void {
  try {
    mkdirSync(dirname(SENT_FILE), { recursive: true });
    writeFileSync(SENT_FILE, JSON.stringify([...sent], null, 2), "utf8");
  } catch (error) {
    console.error("บันทึกสถานะการแจ้งเตือนไม่สำเร็จ:", error);
  }
}

async function resolveReminderChannel(client: Client): Promise<TextBasedChannel | null> {
  if (config.reminderChannelId) {
    const ch = await client.channels.fetch(config.reminderChannelId).catch(() => null);
    if (ch && ch.isTextBased() && "send" in ch) return ch;
  }

  for (const allowed of config.allowedChannels) {
    if (/^\d+$/.test(allowed)) {
      const ch = await client.channels.fetch(allowed).catch(() => null);
      if (ch && ch.isTextBased() && "send" in ch) return ch;
    } else {
      for (const guild of client.guilds.cache.values()) {
        const ch = guild.channels.cache.find(
          (c) => c.name === allowed && c.isTextBased() && "send" in c,
        );
        if (ch && ch.isTextBased()) return ch;
      }
    }
  }

  return null;
}

export function startReminderScheduler(client: Client): NodeJS.Timeout {
  const sent = loadSentIds();

  const checkAndSend = async () => {
    const now = getBangkokParts();
    const due = HOMEWORK_REMINDERS.filter(
      (item) =>
        !sent.has(item.id) &&
        item.year === now.year &&
        item.monthNumber === now.month &&
        item.day === now.day &&
        (now.hour > item.notifyHour ||
          (now.hour === item.notifyHour && now.minute >= item.notifyMinute)),
    );

    if (due.length === 0) return;

    const channel = await resolveReminderChannel(client);
    if (!channel || !("send" in channel) || typeof channel.send !== "function") {
      console.warn("⚠️ ไม่พบช่องสำหรับส่งการแจ้งเตือนการบ้าน (ตั้งค่า REMINDER_CHANNEL_ID ใน .env ได้)");
      return;
    }

    for (const item of due) {
      try {
        await channel.send(formatReminderMessage(item));
        sent.add(item.id);
        saveSentIds(sent);
        console.log(`ส่งการแจ้งเตือน ${item.id} เรียบร้อยแล้ว`);
      } catch (error) {
        console.error(`ส่งการแจ้งเตือน ${item.id} ไม่สำเร็จ:`, error);
      }
    }
  };

  void checkAndSend();
  return setInterval(() => {
    void checkAndSend();
  }, CHECK_INTERVAL_MS);
}
