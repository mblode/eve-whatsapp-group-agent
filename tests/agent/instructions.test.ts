import { afterEach, describe, expect, it, vi } from "vitest";

import instructions from "#instructions.js";

import { failed, groupCtx, inSession, stubBridge } from "./bridge-stub.js";

const prompt = async (): Promise<string> => {
  const resolve = instructions.events["session.started"];
  const result = await inSession(
    async () => await resolve?.({} as never, groupCtx)
  );
  return JSON.stringify(result);
};

describe("group memory in the system prompt", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("nudges an admin about empty categories when memory was read", async () => {
    stubBridge(() => ({ memory: { lore: "old lore" } }));
    const text = await prompt();
    expect(text).toContain("old lore");
    expect(text).toContain("Stored memory has nothing yet for: group_facts");
    expect(text).not.toContain("Group memory unavailable");
  });

  it("never calls memory empty when the bridge could not be read", async () => {
    stubBridge(failed);
    const text = await prompt();
    expect(text).toContain("Group memory unavailable");
    expect(text).not.toContain("nothing yet for");
  });
});
