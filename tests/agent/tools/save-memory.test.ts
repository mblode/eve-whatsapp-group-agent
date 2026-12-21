import { afterEach, describe, expect, it, vi } from "vitest";

import saveMemory from "#tools/save-memory.js";

import { failed, groupCtx, stubBridge } from "../bridge-stub.js";

const input = {
  reason: "test",
  updates: [
    { category: "lore" as const, content: "new lore" },
    { category: "members" as const, content: "new members" },
  ],
};

describe("save-memory", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("reports saved and confirmed when every category lands", async () => {
    stubBridge((_path, body) =>
      body
        ? { saved: true }
        : { memory: { lore: "new lore", members: "new members" } }
    );
    await expect(saveMemory.execute(input, groupCtx)).resolves.toStrictEqual({
      results: [
        { category: "lore", confirmed: true, saved: true },
        { category: "members", confirmed: true, saved: true },
      ],
      saved: true,
    });
  });

  it("says which category failed when only some land", async () => {
    stubBridge((_path, body) => {
      if (!body) {
        return { memory: { lore: "new lore", members: "old members" } };
      }
      return body.category === "members" ? failed() : { saved: true };
    });
    await expect(saveMemory.execute(input, groupCtx)).resolves.toMatchObject({
      results: [
        { category: "lore", confirmed: true, saved: true },
        { category: "members", confirmed: false, saved: false },
      ],
      saved: false,
    });
  });

  it("is not saved when the bridge answers but did not store it", async () => {
    stubBridge((_path, body) => (body ? { saved: false } : { memory: {} }));
    await expect(saveMemory.execute(input, groupCtx)).resolves.toMatchObject({
      saved: false,
    });
  });

  it("leaves a write unconfirmed when the read-back fails", async () => {
    stubBridge((_path, body) => (body ? { saved: true } : failed()));
    await expect(saveMemory.execute(input, groupCtx)).resolves.toMatchObject({
      results: [
        { confirmed: false, saved: true },
        { confirmed: false, saved: true },
      ],
      saved: true,
    });
  });
});
