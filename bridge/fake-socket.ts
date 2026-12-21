import type {
  AnyMessageContent,
  BaileysEventMap,
  WAMessage,
} from "@whiskeysockets/baileys";

import type { WhatsAppSocket } from "./wa-events.js";

/**
 * An in-memory stand-in for a connected Baileys socket, so tests can run the
 * bridge's real handlers with no WhatsApp. It records every send.
 */
export const createFakeSocket = (user: WhatsAppSocket["user"]) => {
  const handlers = new Map<string, (payload: unknown) => unknown>();
  const sent: { id: string; jid: string; text?: string }[] = [];
  let closed = false;
  /** Runs while a send is in progress, before it resolves. */
  const hooks: { onSend?: (sent: WAMessage) => void } = {};
  const guard = (): void => {
    if (closed) {
      throw new Error("Connection Closed");
    }
  };
  const sock: WhatsAppSocket = {
    end: () => Promise.resolve(),
    // Only `on` is used, once per event (bindEvents).
    ev: {
      on: (event: string, handler: (payload: unknown) => unknown) =>
        handlers.set(event, handler),
    } as unknown as WhatsAppSocket["ev"],
    fetchMessageHistory: async () => {
      await guard();
      return "";
    },
    sendMessage: async (jid: string, content: AnyMessageContent) => {
      await guard();
      const id = `sent-${jid}-${sent.length}`;
      const text = "text" in content ? content.text : undefined;
      sent.push({ id, jid, text });
      const message = {
        key: { fromMe: true, id, remoteJid: jid },
        message: { conversation: text },
        messageTimestamp: Math.floor(Date.now() / 1000),
      } as WAMessage;
      hooks.onSend?.(message);
      return message;
    },
    sendPresenceUpdate: async () => {
      await guard();
    },
    updateMediaMessage: (message) => Promise.resolve(message),
    user,
  };
  /** Emit an event and wait for its handler, so a test can assert right after. */
  const deliver = async <E extends keyof BaileysEventMap>(
    event: E,
    payload: BaileysEventMap[E]
  ): Promise<void> => {
    await handlers.get(event)?.(payload);
  };
  /** Drop the connection: sends reject from here on, as Baileys' do. */
  const close = (statusCode: number): Promise<void> => {
    closed = true;
    const error = Object.assign(new Error("closed"), {
      output: { statusCode },
    });
    return deliver("connection.update", {
      connection: "close",
      lastDisconnect: { date: new Date(), error },
    });
  };
  return { close, deliver, hooks, sent, sock };
};
