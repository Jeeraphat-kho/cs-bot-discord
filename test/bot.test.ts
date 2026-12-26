import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { AudioPlayerStatus, StreamType, createAudioResource } from "@discordjs/voice";

// ปิดการเขียนไฟล์ความจำระหว่างรันเทส
process.env.MEMORY_FILE = "false";

const {
  splitText,
  stripThinkingTags,
  hasPendingThinkBlock,
  isAllowedChannelFor,
  removeMention,
} = await import("../src/utils.js");
const { shouldSearch, stripSearchPrefix, extractUrls } = await import("../src/search.js");
const { runExclusive } = await import("../src/queue.js");
const { Speaker, cleanForSpeech, escapeXml } = await import("../src/tts.js");
const { splitForGoogle, toDiscordPcm } = await import("../src/google-tts.js");
const { commands } = await import("../src/commands.js");
const {
  addTurn,
  getHistory,
  clearHistory,
  clearAllHistories,
  seedHistory,
  hasHistory,
} = await import("../src/memory.js");

describe("utils", () => {
  it("splitText preserves fenced code blocks across chunks", () => {
    const codeLines = Array.from({ length: 40 }, (_, i) => `console.log("line ${i + 1}");`).join("\n");
    const input = `นี่คือตัวอย่างโค้ด:\n\`\`\`ts\n${codeLines}\n\`\`\`\nจบแล้วครับ`;
    const chunks = splitText(input, 450);

    assert.ok(chunks.length >= 2);
    for (const chunk of chunks) {
      assert.ok(chunk.length <= 450, `chunk exceeded maxLength: ${chunk.length}`);
      const fenceCount = (chunk.match(/```/g) ?? []).length;
      assert.equal(fenceCount % 2, 0, `unbalanced code fence in chunk:\n${chunk}`);
    }
    assert.ok(chunks[1]!.startsWith("```ts\n"));
  });

  it("stripThinkingTags removes completed and optionally unclosed <think> blocks", () => {
    assert.equal(
      stripThinkingTags("<think>คิดในใจ...</think>\nสวัสดีครับ"),
      "สวัสดีครับ",
    );
    assert.equal(
      stripThinkingTags("<think>กำลังคิดอยู่", true),
      "",
    );
    assert.equal(hasPendingThinkBlock("<think>ยังคิดไม่เสร็จ"), true);
    assert.equal(hasPendingThinkBlock("<think>เสร็จแล้ว</think> ตอบ"), false);
  });

  it("isAllowedChannelFor checks channel id, name, and parent thread", () => {
    assert.equal(isAllowedChannelFor([], "123", null), true);
    assert.equal(isAllowedChannelFor(["ai"], "123", { name: "ai" }), true);
    assert.equal(isAllowedChannelFor(["ai"], "123", { name: "general" }), false);
    assert.equal(
      isAllowedChannelFor(["ai"], "999", {
        name: "thread-1",
        parent: { id: "555", name: "ai" },
      }),
      true,
    );
    assert.equal(
      isAllowedChannelFor(["555"], "999", {
        name: "thread-1",
        parent: { id: "555", name: "other" },
      }),
      true,
    );
  });

  it("removeMention strips bot mention formats", () => {
    assert.equal(removeMention("<@12345> สวัสดี", "12345"), "สวัสดี");
    assert.equal(removeMention("<@!12345>   ช่วยดูหน่อย", "12345"), "ช่วยดูหน่อย");
  });
});

describe("search routing", () => {
  it("does NOT trigger web search on normal coding or conceptual questions", () => {
    assert.equal(shouldSearch("async/await คืออะไร"), false);
    assert.equal(shouldSearch("ทำไมโค้ด TypeScript นี้ถึง error?"), false);
    assert.equal(shouldSearch("ช่วยอธิบาย Big O หน่อยได้ไหม"), false);
    assert.equal(shouldSearch("วันนี้วันอะไร"), false);
    assert.equal(shouldSearch("ตอนนี้กี่โมง?"), false);
  });

  it("triggers web search for explicit commands and live real-world queries", () => {
    assert.equal(shouldSearch("ค้นหา Node.js 24 features"), true);
    assert.equal(shouldSearch("search TypeScript 5.8"), true);
    assert.equal(shouldSearch("สภาพอากาศเชียงใหม่วันนี้"), true);
    assert.equal(shouldSearch("ข่าว AI ล่าสุด"), true);
    assert.equal(shouldSearch("ราคาทองวันนี้เท่าไหร่"), true);
    assert.equal(shouldSearch("ผลบอลเมื่อคืน"), true);
  });

  it("stripSearchPrefix and extractUrls clean inputs properly", () => {
    assert.equal(stripSearchPrefix("ค้นหา: ราคาทองวันนี้"), "ราคาทองวันนี้");
    assert.equal(stripSearchPrefix("google TypeScript docs"), "TypeScript docs");
    assert.deepEqual(
      extractUrls("ช่วยสรุป https://example.com/a?x=1, และ https://github.com/test."),
      ["https://example.com/a?x=1", "https://github.com/test"],
    );
  });
});

describe("tts", () => {
  it("cleanForSpeech keeps plain text and replaces unreadable parts", () => {
    assert.equal(cleanForSpeech("สวัสดีครับ  ทุกคน"), "สวัสดีครับ ทุกคน");
    assert.equal(cleanForSpeech("ดูนี่ https://example.com/a?b=1 สิ"), "ดูนี่ ลิงก์ สิ");
    assert.equal(cleanForSpeech("**เย้** <:pog:123456> 🎉"), "เย้");
    assert.equal(cleanForSpeech("ลอง ```ts\nconst a = 1;\n``` ดู"), "ลอง โค้ด ดู");
    assert.equal(cleanForSpeech("ตอนจบคือ ||พระเอกตาย||"), "ตอนจบคือ สปอยล์");
  });

  it("cleanForSpeech returns empty when nothing is speakable and caps length", () => {
    assert.equal(cleanForSpeech("😂😂 ..."), "");
    assert.equal(cleanForSpeech(""), "");
    assert.ok(cleanForSpeech("ก".repeat(4000)).length < 520);
  });

  it("escapeXml prevents chat text from injecting SSML", () => {
    assert.equal(escapeXml(`<break/> & "x"`), "&lt;break/&gt; &amp; &quot;x&quot;");
  });

  it("splitForGoogle respects the limit without losing text", () => {
    const thai = "สวัสดีครับวันนี้อากาศดีมาก".repeat(20);
    for (const input of [thai, "a".repeat(450)]) {
      const chunks = splitForGoogle(input);
      assert.ok(chunks.every((c) => c.length > 0 && c.length <= 200));
      assert.equal(chunks.join(""), input);
    }
  });

  it("toDiscordPcm upsamples to whole 20ms stereo frames", () => {
    const pcm = toDiscordPcm(new Float32Array(2400).fill(0.5), 24_000); // 100ms
    assert.equal(pcm.length, 3840 * 5);
    assert.equal(pcm.readInt16LE(0), 16384);
    assert.equal(pcm.readInt16LE(2), 16384);
  });

  it("kill stops current speech, clears the queue and still accepts new messages", async () => {
    const speaker = new Speaker();
    const spoken: string[] = [];
    Object.assign(speaker, {
      synthesize: async ({ text }: { text: string }) => {
        spoken.push(text);
        await sleep(5);
        return createAudioResource(Readable.from([Buffer.alloc(3840 * 50)]), {
          inputType: StreamType.Raw,
        });
      },
    });
    const say = (text: string) => speaker.enqueue({ text, voice: "test" });
    const isIdle = () => speaker.player.state.status === AudioPlayerStatus.Idle;

    assert.equal(speaker.kill(), false);

    // หยุดระหว่างกำลังเล่นเสียง
    say("a");
    say("b");
    await sleep(50);
    assert.equal(isIdle(), false);
    assert.equal(speaker.kill(), true);
    await sleep(50);
    assert.ok(isIdle());
    assert.deepEqual(spoken, ["a"]);

    // หยุดระหว่างกำลังสังเคราะห์เสียง
    say("c");
    say("d");
    assert.equal(speaker.kill(), true);
    await sleep(50);
    assert.ok(isIdle());
    assert.deepEqual(spoken, ["a", "c"]);

    say("e");
    await sleep(50);
    assert.equal(isIdle(), false);
    assert.deepEqual(spoken, ["a", "c", "e"]);
    speaker.close();
  });

  it("all slash commands serialize for registration", () => {
    const names = commands.map((c) => c.data.toJSON().name);
    assert.ok(names.includes("tts"));
    assert.equal(new Set(names).size, names.length);
  });
});

describe("queue & memory", () => {
  beforeEach(() => {
    clearAllHistories();
  });

  it("runExclusive executes tasks sequentially per key even if one fails", async () => {
    const order: string[] = [];
    const p1 = runExclusive("k1", async () => {
      await new Promise((r) => setTimeout(r, 20));
      order.push("first");
      return 1;
    });
    const p2 = runExclusive("k1", async () => {
      order.push("second-fail");
      throw new Error("boom");
    });
    const p3 = runExclusive("k1", async () => {
      order.push("third");
      return 3;
    });

    assert.equal(await p1, 1);
    await assert.rejects(p2, /boom/);
    assert.equal(await p3, 3);
    assert.deepEqual(order, ["first", "second-fail", "third"]);
  });

  it("memory stores, seeds, trims, and clears history safely", () => {
    const key = "channel:test";
    assert.equal(hasHistory(key), false);

    seedHistory(key, [
      { role: "user", content: "[Alice]: hi" },
      { role: "assistant", content: "hello" },
    ]);
    assert.equal(hasHistory(key), true);
    assert.equal(getHistory(key).length, 2);

    // seedHistory should not overwrite existing history
    seedHistory(key, [{ role: "user", content: "ignored" }]);
    assert.equal(getHistory(key).length, 2);

    addTurn(key, { role: "user", content: "[Bob]: " + "x".repeat(4000) });
    const history = getHistory(key);
    assert.equal(history.length, 3);
    assert.ok(history[2]!.content.length <= 3503);

    clearHistory(key);
    assert.equal(hasHistory(key), false);
  });
});
