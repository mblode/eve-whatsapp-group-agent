import { afterEach, describe, expect, it, vi } from "vitest";

import instructions from "#instructions.js";
import saveMemory from "#tools/save-memory.js";

import { failed, groupCtx, inSession, stubBridge } from "../bridge-stub.js";

const input = {
  reason: "test",
  updates: [
    { category: "lore" as const, content: "new lore" },
    { category: "members" as const, content: "new members" },
  ],
};

/** Save in a session whose prompt was built first, as eve does. */
const save = () =>
  inSession(async () => {
    await instructions.events["session.started"]?.({} as never, groupCtx);
    return await saveMemory.execute(input, groupCtx);
  });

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
    await expect(save()).resolves.toStrictEqual({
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
    await expect(save()).resolves.toMatchObject({
      results: [
        { category: "lore", confirmed: true, saved: true },
        { category: "members", confirmed: false, saved: false },
      ],
      saved: false,
    });
  });

  it("is not saved when the bridge answers but did not store it", async () => {
    stubBridge((_path, body) => (body ? { saved: false } : { memory: {} }));
    await expect(save()).resolves.toMatchObject({
      saved: false,
    });
  });

  it("leaves a write unconfirmed when the read-back fails", async () => {
    let reads = 0;
    stubBridge((_path, body) => {
      if (body) {
        return { saved: true };
      }
      reads += 1;
      return reads === 1 ? { memory: {} } : failed();
    });
    await expect(save()).resolves.toMatchObject({
      results: [
        { confirmed: false, saved: true },
        { confirmed: false, saved: true },
      ],
      saved: true,
    });
  });

  it("writes nothing when memory could not be read for the prompt", async () => {
    let reads = 0;
    let writes = 0;
    stubBridge((_path, body) => {
      if (body) {
        writes += 1;
        return { saved: true };
      }
      // Down for the prompt, back up by the time the tool runs.
      reads += 1;
      return reads === 1 ? failed() : { memory: { lore: "old lore" } };
    });
    await expect(save()).resolves.toMatchObject({ saved: false });
    expect(writes).toBe(0);
  });

  it("writes nothing in a session that never built the prompt", async () => {
    let writes = 0;
    stubBridge((_path, body) => {
      writes += body ? 1 : 0;
      return { saved: true };
    });
    await expect(
      inSession(async () => await saveMemory.execute(input, groupCtx))
    ).resolves.toMatchObject({ saved: false });
    expect(writes).toBe(0);
  });
});
