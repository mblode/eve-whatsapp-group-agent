import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import type { WAMessage } from "@whiskeysockets/baileys";

import { createFakeSocket } from "./fake-socket.js";
import type * as Bridge from "./index.js";

/**
 * Boots the whole bridge for an e2e test: index.ts's real handlers, store and
 * HTTP API against a fake socket and a fake eve endpoint, with no WhatsApp.
 * index.ts holds one bridge per process, so call `startBridge` once per test
 * file (`tsx --test` gives each file its own process).
 */

export const GROUP = "120000000000000001@g.us";
export const BOT = "15555550100";
export const MAINTAINER = "15555550102@s.whatsapp.net";
const SECRET = "test-secret";

type FakeSocket = ReturnType<typeof createFakeSocket>;

interface Ask {
  context?: string[];
  message: string;
}

const freePort = async (): Promise<number> => {
  const probe = createServer().listen(0);
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, "close");
  return port;
};

/** Poll until `check` passes; for the bridge's fire-and-forget work. */
export const waitFor = async (
  check: () => boolean | Promise<boolean>,
  what: string,
  deadline = Date.now() + 5000
): Promise<void> => {
  if (await check()) {
    return;
  }
  if (Date.now() > deadline) {
    throw new Error(`timed out waiting for ${what}`);
  }
  await sleep(10);
  await waitFor(check, what, deadline);
};

let seq = 0;

export const groupMessage = (
  text: string,
  { mention = true }: { mention?: boolean } = {}
): WAMessage => {
  seq += 1;
  return {
    key: {
      fromMe: false,
      id: `in-${seq}`,
      participant: "15555550101@s.whatsapp.net",
      remoteJid: GROUP,
    },
    message: {
      extendedTextMessage: {
        contextInfo: mention ? { mentionedJid: [`${BOT}@s.whatsapp.net`] } : {},
        text,
      },
    },
    messageTimestamp: Math.floor(Date.now() / 1000),
    pushName: "Sam",
  };
};

export const startBridge = async () => {
  const asks: Ask[] = [];
  // Swap `eve.reply` to hold a turn open or fail it.
  const eve: { reply: (ask: Ask) => string | Promise<string> } = {
    reply: () => "Pizza at 7.",
  };
  const eveServer = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) {
      body += String(chunk);
    }
    const ask = JSON.parse(body) as Ask;
    asks.push(ask);
    try {
      const reply = await eve.reply(ask);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ reply }));
    } catch {
      // A 4xx, so the bridge doesn't retry it.
      res.writeHead(400).end();
    }
  }).listen(0);
  await once(eveServer, "listening");

  const port = await freePort();
  const api = `http://127.0.0.1:${port}`;
  const dir = mkdtempSync(path.join(tmpdir(), "bridge-e2e-"));
  const authDir = path.join(dir, "auth");
  Object.assign(process.env, {
    ALLOWED_GROUPS: GROUP,
    AUTH_DIR: authDir,
    EVE_URL: `http://127.0.0.1:${(eveServer.address() as AddressInfo).port}`,
    LOG_LEVEL: "silent",
    MAINTAINER_JID: MAINTAINER,
    PORT: String(port),
    WHATSAPP_BRIDGE_SECRET: SECRET,
  });

  // One entry per connection; a reconnect asks for another.
  const sockets: FakeSocket[] = [];
  const wa = (): FakeSocket => sockets.at(-1) as FakeSocket;
  // Set to make that many connection attempts reject.
  const connections = { failures: 0 };
  const connect = () => {
    if (connections.failures > 0) {
      connections.failures -= 1;
      return Promise.reject(new Error("volume read error"));
    }
    const socket = createFakeSocket({ id: `${BOT}:1@s.whatsapp.net` });
    sockets.push(socket);
    return Promise.resolve(socket.sock);
  };

  // Imported only now: index.ts reads its env and binds its port on import.
  const bridge: typeof Bridge = await import("./index.js");
  await bridge.main(connect);
  const open = () => wa().deliver("connection.update", { connection: "open" });
  await open();

  return {
    asks,
    authDir,
    bridge,
    connections,
    dir,
    eve,
    /** Deliver messages as part of a history sync. */
    history: (messages: WAMessage[]) =>
      wa().deliver("messaging-history.set", {
        chats: [],
        contacts: [],
        messages,
      }),
    /** The stored transcript of a chat, as the agent reads it. */
    messages: async (jid: string = GROUP): Promise<string[]> => {
      const res = await fetch(
        `${api}/messages?group=${encodeURIComponent(jid)}`,
        { headers: { "x-bridge-secret": SECRET } }
      );
      const { messages } = (await res.json()) as { messages: { x: string }[] };
      return messages.map((m) => m.x);
    },
    open,
    port,
    /** POST to the bridge's own HTTP API, as the agent does. */
    post: (route: string, body: object): Promise<Response> =>
      fetch(`${api}${route}`, {
        body: JSON.stringify(body),
        headers: { "x-bridge-secret": SECRET },
        method: "POST",
      }),
    receive: (msg: WAMessage, type: "append" | "notify" = "notify") =>
      wa().deliver("messages.upsert", { messages: [msg], type }),
    sentTexts: () => sockets.flatMap((s) => s.sent.map(({ text }) => text)),
    sockets,
    stop: async () => {
      await bridge.shutdown("test");
      eveServer.closeAllConnections();
      eveServer.close();
      rmSync(dir, { force: true, recursive: true });
    },
    wa,
  };
};
