import type { Readable } from "node:stream";

import { withTimeout } from "./with-timeout.js";

export interface DownloadLimits {
  maxBytes: number;
  timeoutMs: number;
}

/**
 * Read a media stream into memory, or null as soon as it passes `maxBytes`.
 * Rejects when the whole download takes longer than `timeoutMs`: Baileys sets no
 * limit of its own, and a stalled download would hold up that chat's replies.
 */
export const downloadCapped = async (
  open: () => Promise<Readable>,
  { maxBytes, timeoutMs }: DownloadLimits
): Promise<Buffer | null> => {
  let stream: Readable | undefined;
  let expired = false;
  const read = async (): Promise<Buffer | null> => {
    stream = await open();
    if (expired) {
      stream.destroy();
      return null;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stream) {
      size += (chunk as Buffer).length;
      if (size > maxBytes) {
        return null;
      }
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks);
  };
  try {
    return await withTimeout(read(), timeoutMs, "media download");
  } finally {
    expired = true;
    stream?.destroy();
  }
};
