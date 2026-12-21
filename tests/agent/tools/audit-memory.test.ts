import { afterEach, describe, expect, it, vi } from "vitest";

import auditMemory from "#tools/audit-memory.js";

import { groupCtx, stubBridge } from "../bridge-stub.js";

describe("audit-memory", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("does not count the bot's own replies as an unknown member", async () => {
    const messages = [
      { n: "Zed Newcomer", role: "user", s: "1", t: 1, x: "hi" },
      { n: "Botname", role: "assistant", s: "2", t: 2, x: "hello" },
    ];
    stubBridge((path) => (path === "/messages" ? { messages } : {}));
    await expect(auditMemory.execute({}, groupCtx)).resolves.toMatchObject({
      available: true,
      metrics: { unknownActive: ["Zed Newcomer"] },
    });
  });
});
