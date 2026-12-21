// oxlint-disable no-import-node-test, prefer-importing-vitest-globals -- run via node's built-in test runner (tsx --test), not vitest
import assert from "node:assert/strict";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";

import type { WAMessage } from "@whiskeysockets/baileys";

import {
  BOT,
  groupMessage,
  MAINTAINER,
  startBridge,
  waitFor,
} from "./e2e-harness.js";

/** What the bridge does with the messages WhatsApp really delivers. */

let t: Awaited<ReturnType<typeof startBridge>>;

const contextOf = (ask: { context?: string[] } | undefined): string =>
  (ask?.context ?? []).join("\n");

/** An edit of `original`, as Baileys upserts it: a new id, pointing at the old. */
const editOf = (original: WAMessage, text: string): WAMessage => {
  const edit = groupMessage(text);
  return {
    ...edit,
    message: {
      protocolMessage: { editedMessage: edit.message, key: original.key },
    },
  };
};

/** Run `work` while no transcript can be written, as on a full volume. */
const withoutTranscripts = async (work: () => Promise<void>): Promise<void> => {
  const dir = path.join(t.dir, "messages");
  renameSync(dir, `${dir}.aside`);
  writeFileSync(dir, "");
  try {
    await work();
  } finally {
    rmSync(dir);
    renameSync(`${dir}.aside`, dir);
  }
};

before(async () => {
  t = await startBridge();
});

beforeEach(() => {
  t.asks.length = 0;
  t.eve.reply = () => "Pizza at 7.";
});

after(() => t.stop());

test("a mention is answered and both sides are recorded", async () => {
  await t.receive(groupMessage(`@${BOT} what's for dinner`));
  assert.equal(t.asks.length, 1);
  assert.equal(t.asks[0].message, "what's for dinner");
  assert.equal(t.sentTexts().at(-1), "Pizza at 7.");
  const rows = await t.messages();
  assert.ok(rows.includes(`@${BOT} what's for dinner`));
  assert.ok(rows.includes("Pizza at 7."));
});

test("messages missed while offline are recorded once and never answered", async () => {
  const sent = t.sentTexts().length;
  const missed = groupMessage(`@${BOT} asked while you were down`);
  const selfChat = `${BOT}@s.whatsapp.net`;
  const own = groupMessage("the bot's own send, echoed");
  own.key = { fromMe: true, id: "own-send", remoteJid: selfChat };
  await t.receive(missed, "append");
  await t.receive(missed, "append");
  await t.receive(own, "append");

  const rows = await t.messages();
  assert.equal(
    rows.filter((x) => x.includes("asked while you were down")).length,
    1
  );
  assert.deepEqual(await t.messages(selfChat), []);
  assert.equal(t.asks.length, 0);
  assert.equal(t.sentTexts().length, sent);
});

test("an edited-in mention is answered once, without its old text as context", async () => {
  const original = groupMessage("what time is lunch", { mention: false });
  await t.receive(original);
  await t.receive(groupMessage("I vote noodles", { mention: false }));
  await t.receive(editOf(original, `@${BOT} what time is lunch?`));
  await t.receive(editOf(original, `@${BOT} what time is lunch??`));

  assert.equal(t.asks.length, 1);
  assert.equal(t.asks[0].message, "what time is lunch?");
  assert.match(contextOf(t.asks[0]), /I vote noodles/u);
  assert.doesNotMatch(contextOf(t.asks[0]), /what time is lunch/u);
});

test("a disappearing message is read, a view-once one is not", async () => {
  const plain = groupMessage(`@${BOT} vanishing question`);
  await t.receive({
    ...plain,
    message: { ephemeralMessage: { message: plain.message } },
  });
  assert.equal(t.asks.at(-1)?.message, "vanishing question");

  await t.receive({
    ...groupMessage(""),
    message: {
      ephemeralMessage: {
        message: { imageMessage: { caption: "once only", viewOnce: true } },
      },
    },
  });
  const rows = await t.messages();
  assert.ok(rows.some((x) => x.includes("vanishing question")));
  assert.ok(!rows.some((x) => x.includes("once only")));
});

test("a message that only decrypts on the second delivery is answered", async () => {
  const msg = groupMessage(`@${BOT} can you read this?`);
  await t.receive({ ...msg, message: undefined });
  await t.receive(msg);
  await t.receive(msg);
  assert.equal(t.asks.length, 1);
});

test("a missed message whose text only arrives later is still not answered", async () => {
  const missed = groupMessage(`@${BOT} asked before the restart`);
  await t.receive({ ...missed, message: undefined }, "append");
  // WhatsApp resends the content on its own, as if it were live.
  await t.receive(missed, "notify");
  assert.equal(t.asks.length, 0);
  const rows = await t.messages();
  assert.ok(rows.some((x) => x.includes("before the restart")));
});

test("an old message is recorded but not answered, however it arrives", async () => {
  const old = groupMessage(`@${BOT} asked an hour ago`);
  old.messageTimestamp = Math.floor(Date.now() / 1000) - 3600;
  await t.receive(old);
  assert.equal(t.asks.length, 0);
  const rows = await t.messages();
  assert.ok(rows.some((x) => x.includes("an hour ago")));
});

test("a live message is answered when clocks disagree or it has no time", async () => {
  const now = Math.floor(Date.now() / 1000);
  for (const [i, messageTimestamp] of [
    now - 120,
    now + 120,
    now + 86_400,
    undefined,
    0,
  ].entries()) {
    const text = `clock case ${i}`;
    const msg = { ...groupMessage(`@${BOT} ${text}`), messageTimestamp };
    t.receive(msg);
  }
  await waitFor(() => t.asks.length === 5, "every live message to be answered");
});

test("an edit that arrived while offline is not answered", async () => {
  const original = groupMessage("lunch spot", { mention: false });
  await t.receive(original);
  await t.receive(editOf(original, `@${BOT} lunch spot?`), "append");
  assert.equal(t.asks.length, 0);
});

test("messages sent during a turn are recorded before it ends", async () => {
  const turn = Promise.withResolvers<string>();
  t.eve.reply = () => turn.promise;
  const answered = t.receive(groupMessage(`@${BOT} slow question`));
  await waitFor(() => t.asks.length === 1, "the turn to start");
  await t.receive(groupMessage("said meanwhile", { mention: false }));
  const rows = await t.messages();
  assert.ok(rows.includes("said meanwhile"));
  turn.resolve("done");
  await answered;
  assert.equal(t.sentTexts().at(-1), "done");
});

test("a turn that fails leaves a short note instead of silence", async () => {
  t.eve.reply = () => {
    throw new Error("agent down");
  };
  await t.receive(groupMessage(`@${BOT} doomed question`));
  assert.match(String(t.sentTexts().at(-1)), /^Something went wrong/u);
});

test("a message in both the history sync and the catch-up is stored once", async () => {
  const count = async (text: string) => {
    const rows = await t.messages();
    return rows.filter((x) => x.includes(text)).length;
  };
  const synced = groupMessage("in both places", { mention: false });
  await t.history([synced]);
  await t.receive(synced, "append");
  assert.equal(await count("in both places"), 1);

  // The sync can carry a message before its content is readable.
  const empty = groupMessage("readable later", { mention: false });
  await t.history([{ ...empty, message: undefined }]);
  await t.receive(empty, "append");
  await t.history([empty]);
  assert.equal(await count("readable later"), 1);

  // Nor may a sync that failed to store it.
  const unstored = groupMessage("sync hit a full volume", { mention: false });
  await withoutTranscripts(() => t.history([unstored]));
  await t.receive(unstored, "append");
  assert.equal(await count("sync hit a full volume"), 1);

  // A sync must not cost a live question its answer.
  const live = groupMessage(`@${BOT} synced and live`);
  await t.history([live]);
  await t.receive(live);
  assert.equal(await count("synced and live"), 1);
  assert.equal(t.asks.length, 1);
});

test("a reply that can't be recorded is still sent once, with no failure note", async () => {
  const original = groupMessage(`@${BOT} full volume`);
  const sent = t.sentTexts().length;
  await withoutTranscripts(async () => {
    await t.receive(original);
  });
  // The question counts as answered, so editing it asks nothing again.
  await t.receive(editOf(original, `@${BOT} full volume?`));
  assert.deepEqual(t.sentTexts().slice(sent), ["Pizza at 7."]);
});

test("/send reports success once delivered, even if recording fails", async () => {
  const sent = t.sentTexts().length;
  await withoutTranscripts(async () => {
    const res = await t.post("/send", { jid: MAINTAINER, text: "heads up" });
    assert.equal(res.status, 200);
  });
  assert.deepEqual(t.sentTexts().slice(sent), ["heads up"]);
});

test("the bot's own reply in the self-chat is never answered", async () => {
  const jid = `${BOT}@s.whatsapp.net`;
  const echoes: Promise<void>[] = [];
  // The echo can land before the send that caused it has resolved.
  t.wa().hooks.onSend = (sent) => echoes.push(t.receive(sent));
  await t.receive({
    key: { fromMe: true, id: "note-to-self", remoteJid: jid },
    message: { conversation: "remind me" },
    messageTimestamp: Math.floor(Date.now() / 1000),
  });
  await Promise.all(echoes);
  t.wa().hooks.onSend = undefined;
  assert.equal(echoes.length, 1);
  assert.equal(t.asks.length, 1);
});

// Last: it shuts the bridge down.
test("while shutting down, new messages are recorded but not answered", async () => {
  const turn = Promise.withResolvers<string>();
  t.eve.reply = () => turn.promise;
  const answered = t.receive(groupMessage(`@${BOT} last question`));
  await waitFor(() => t.asks.length === 1, "the turn to start");
  let secondDone = false;
  const stopped = t.bridge.shutdown("SIGTERM");
  const second = async () => {
    await t.bridge.shutdown("SIGINT");
    secondDone = true;
  };
  const secondStopped = second();

  // Not awaited yet: were it answered, it would queue behind the held turn.
  const late = t.receive(groupMessage(`@${BOT} asked during shutdown`));
  await waitFor(async () => {
    const rows = await t.messages();
    return rows.some((x) => x.includes("asked during shutdown"));
  }, "the late message to be recorded");
  // A second signal waits for the same shutdown instead of cutting it short.
  assert.equal(secondDone, false);

  turn.resolve("last answer");
  await Promise.all([answered, late, stopped, secondStopped]);
  assert.equal(t.asks.length, 1);
  assert.equal(t.sentTexts().at(-1), "last answer");
});
