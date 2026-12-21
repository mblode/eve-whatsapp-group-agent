import type { AsyncLocalStorage } from "node:async_hooks";

import { vi } from "vitest";

export const GROUP = "120000000000000001@g.us";
export const ADMIN = "15555550101@s.whatsapp.net";

/** Tool context for the synthetic admin speaking in the synthetic group. */
export const groupCtx = {
  session: {
    auth: {
      current: { attributes: { groupJid: GROUP }, principalId: ADMIN },
    },
  },
} as never;

/**
 * Run `work` as one eve session, with a fresh store for `defineState`. eve has no
 * public test helper for this, so it stands in for the container eve provides.
 */
export const inSession = <T>(work: () => Promise<T>): Promise<T> => {
  const values = new Map<string, unknown>();
  const container = {
    ensure: (key: { name: string }, initial: () => unknown) => {
      if (!values.has(key.name)) {
        values.set(key.name, initial());
      }
      return values.get(key.name);
    },
    set: (key: { name: string }, value: unknown) => values.set(key.name, value),
  };
  const { [Symbol.for("eve.context-storage")]: storage } =
    globalThis as unknown as Record<symbol, AsyncLocalStorage<unknown>>;
  return storage.run(container, work);
};

/** A 400 fails without the client's retry pause. */
export const failed = (): Response => new Response("bad", { status: 400 });

/**
 * Point the bridge client at a stub: `reply` gets the path and the parsed body
 * and returns the JSON to answer with, or a Response. Undo with
 * `vi.unstubAllEnvs()` and `vi.unstubAllGlobals()`.
 */
export const stubBridge = (
  reply: (pathname: string, body?: Record<string, string>) => unknown
): void => {
  vi.stubEnv("BRIDGE_URL", "http://bridge.test");
  vi.stubEnv("WHATSAPP_BRIDGE_SECRET", "test-secret");
  vi.stubEnv("MEMORY_ADMIN_JIDS", ADMIN);
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    const body =
      typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const answer = reply(new URL(url).pathname, body);
    return Promise.resolve(
      answer instanceof Response ? answer : Response.json(answer)
    );
  });
};
