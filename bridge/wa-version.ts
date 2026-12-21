import type { WAVersion } from "@whiskeysockets/baileys";
import type { Logger } from "pino";

import { withTimeout } from "./with-timeout.js";

/**
 * What Baileys' version lookup returns. It never throws: a failed lookup
 * resolves to the installed package's pin with `isLatest: false`.
 */
interface VersionLookup {
  error?: unknown;
  isLatest: boolean;
  version: WAVersion;
}

/**
 * The WhatsApp Web version to connect with, or undefined to use the one the
 * installed Baileys ships with. Logged when the lookup fails, because WhatsApp
 * refuses a version it has retired with an error that doesn't mention versions.
 */
export const resolveWaVersion = async (
  lookup: () => Promise<VersionLookup>,
  logger: Pick<Logger, "warn">,
  timeoutMs = 10_000
): Promise<WAVersion | undefined> => {
  try {
    const { error, isLatest, version } = await withTimeout(
      lookup(),
      timeoutMs,
      "version lookup"
    );
    if (isLatest) {
      return version;
    }
    logger.warn({ err: error }, "version lookup failed, using the built-in");
  } catch (error) {
    logger.warn({ err: error }, "version lookup failed, using the built-in");
  }
  return undefined;
};
