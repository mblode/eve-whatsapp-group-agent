import { setTimeout as delay } from "node:timers/promises";

/** Reject once `timeoutMs` passes without `work` settling. `work` runs on. */
export const withTimeout = async <T>(
  work: Promise<T>,
  timeoutMs: number,
  what: string
): Promise<T> => {
  const settled = new AbortController();
  const expire = async (): Promise<never> => {
    await delay(timeoutMs, undefined, { signal: settled.signal });
    throw new Error(`${what} timed out after ${timeoutMs}ms`);
  };
  try {
    return await Promise.race([work, expire()]);
  } finally {
    settled.abort();
  }
};
