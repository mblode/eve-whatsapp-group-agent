import { afterEach, describe, expect, it, vi } from "vitest";

import { toArchiveDate } from "#lib/live-tail.js";
import type { ReactedMessage } from "#lib/reactions.js";
import getReactions, { dedupTop, topKey } from "#tools/get-reactions.js";

import { groupCtx, stubBridge } from "../bridge-stub.js";

const T = 1_750_000_000;
const archive = vi.hoisted(() => ({ rows: [] as unknown[] }));
vi.mock(import("#lib/chat-archive.js"), async (original) => ({
  ...(await original()),
  loadArchive: () => archive.rows as never,
}));

const msg = (over: Partial<ReactedMessage>): ReactedMessage => ({
  emojis: { "🔥": over.reactions ?? 1 },
  from: "Alice",
  reactions: 1,
  text: "gm",
  ...over,
});

describe("get-reactions dedupTop", () => {
  it("keeps same-author/same-text messages on different dates separate", () => {
    const map = dedupTop([
      msg({ date: "1/3/2025", reactions: 2 }),
      msg({ date: "2/3/2025", reactions: 5 }),
    ]);
    // Distinct days ⇒ two distinct keys ⇒ both survive (not collapsed).
    expect(map.size).toBe(2);
    const counts = [...map.values()].map((m) => m.reactions).toSorted();
    expect(counts).toStrictEqual([2, 5]);
  });

  it("merges identical date+author+text, keeping the higher count", () => {
    const map = dedupTop([
      msg({ date: "1/3/2025", reactions: 2 }),
      msg({ date: "1/3/2025", reactions: 7 }),
    ]);
    expect(map.size).toBe(1);
    expect([...map.values()][0].reactions).toBe(7);
  });

  it("does not let a later, lower count overwrite the higher one", () => {
    const map = dedupTop([
      msg({ date: "1/3/2025", reactions: 9 }),
      msg({ date: "1/3/2025", reactions: 3 }),
    ]);
    expect([...map.values()][0].reactions).toBe(9);
  });

  it("treats a missing date distinctly from a dated row", () => {
    const dated = msg({ date: "1/3/2025" });
    const undated = msg({ date: undefined });
    expect(topKey(dated)).not.toBe(topKey(undated));
    expect(dedupTop([dated, undated]).size).toBe(2);
  });

  it("distinguishes different authors and different text", () => {
    const map = dedupTop([
      msg({ date: "1/3/2025", from: "Alice", text: "gm" }),
      msg({ date: "1/3/2025", from: "Bob", text: "gm" }),
      msg({ date: "1/3/2025", from: "Alice", text: "gn" }),
    ]);
    expect(map.size).toBe(3);
  });
});

const run = async (reactions: unknown[], messages: unknown[]) => {
  stubBridge((path) => (path === "/reactions" ? { reactions } : { messages }));
  return await getReactions.execute({}, groupCtx);
};

describe("get-reactions merge", () => {
  afterEach(() => {
    archive.rows = [];
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("counts a message that is both baked and live once", async () => {
    // Longer than the display limit, so both copies are cut to the same text.
    const text = "x".repeat(300);
    archive.rows = [
      { r: [{ e: "🔥", n: 2 }], s: "Alice", t: toArchiveDate(T), x: text },
    ];
    const res = await run(
      ["1", "2", "3"].map((s) => ({ emoji: "🔥", s, t: T, target: "m1" })),
      [{ id: "m1", n: "Alice", s: "9", t: T, x: text }]
    );
    expect(res.top).toHaveLength(1);
    expect(res.top[0].reactions).toBe(3);
    expect(res.byEmoji).toStrictEqual({ "🔥": 3 });
    expect(res.totalReactions).toBe(3);
  });

  it("keeps reactions to different unbuffered messages apart", async () => {
    const res = await run(
      ["m1", "m2"].map((target) => ({ emoji: "👍", s: "1", t: T, target })),
      []
    );
    expect(res.top).toHaveLength(2);
    expect(res.totalReactions).toBe(2);
  });
});
