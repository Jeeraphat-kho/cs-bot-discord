import { config } from "./config.js";

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

/** เก็บประวัติการสนทนาแยกตาม channel (คีย์คือ channel id) */
const histories = new Map<string, ChatTurn[]>();

export function getHistory(key: string): ChatTurn[] {
  return histories.get(key) ?? [];
}

export function addTurn(key: string, turn: ChatTurn): void {
  const list = histories.get(key) ?? [];
  list.push(turn);
  while (list.length > config.maxHistory) {
    list.shift();
  }
  histories.set(key, list);
}

export function clearHistory(key: string): void {
  histories.delete(key);
}

export function clearAllHistories(): void {
  histories.clear();
}
