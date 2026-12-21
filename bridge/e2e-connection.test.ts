// oxlint-disable no-import-node-test, prefer-importing-vitest-globals -- run via node's built-in test runner (tsx --test), not vitest
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import path from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { BOT, groupMessage, startBridge, waitFor } from "./e2e-harness.js";

/** What survives a dropped connection. */

let t: Awaited<ReturnType<typeof startBridge>>;

before(async () => {
  t = await startBridge();
});

after(() => t.stop());

test("a reply finished after a reconnect goes out on the new socket", async () => {
  const turn = Promise.withResolvers<string>();
  t.eve.reply = () => turn.promise;
  const answered = t.receive(groupMessage(`@${BOT} long question`));
  await waitFor(() => t.asks.length === 1, "the turn to start");

  await t.wa().close(428);
  assert.equal(t.sockets.length, 2);
  turn.resolve("long answer");
  // Long enough for the reply to be ready before the connection is.
  await sleep(100);
  await t.open();
  await answered;
  assert.deepEqual(
    t.sockets[1].sent.map(({ text }) => text),
    ["long answer"]
  );
});

test("a connection attempt that fails is tried again", async () => {
  const connectionsBefore = t.sockets.length;
  t.connections.failures = 1;
  await t.wa().close(428);
  assert.equal(t.sockets.length, connectionsBefore + 1);
  await t.open();
});

test("once connected, the next drop is retried at once again", async () => {
  t.connections.failures = 1;
  await t.wa().close(428);
  await t.open();
  const started = performance.now();
  await t.wa().close(428);
  // Still counting the earlier failure, this would wait two seconds.
  assert.ok(performance.now() - started < 900);
  await t.open();
});

test("late events from a replaced socket change nothing", async () => {
  const old = t.wa();
  await old.close(428);
  await t.open();
  const connections = t.sockets.length;
  await old.close(428);
  assert.equal(t.sockets.length, connections);
  const answered = t.sentTexts().length;
  t.eve.reply = () => "still here";
  await t.receive(groupMessage(`@${BOT} are you there`));
  assert.deepEqual(t.sentTexts().slice(answered), ["still here"]);
});

test("a logout sets the dead login aside and offers a new pairing", async () => {
  mkdirSync(t.authDir, { recursive: true });
  writeFileSync(path.join(t.authDir, "creds.json"), "{}");
  const connectionsBefore = t.sockets.length;
  await t.wa().close(401);
  assert.equal(t.sockets.length, connectionsBefore + 1);
  const names = readdirSync(t.dir);
  assert.ok(!names.includes("auth"));
  const retired = names.find((name) => name.startsWith("auth.logged-out-"));
  assert.ok(retired);
  assert.deepEqual(readdirSync(path.join(t.dir, retired)), ["creds.json"]);
});

test("a logout whose login can't be set aside stops reconnecting", async () => {
  await t.open();
  // The login is already gone, so there is nothing to rename.
  rmSync(t.authDir, { force: true, recursive: true });
  const connections = t.sockets.length;
  await t.wa().close(401);
  assert.equal(t.sockets.length, connections);
});

test("shutdown finishes even with an HTTP request left hanging", async () => {
  const socket = connect(t.port, "127.0.0.1");
  // The bridge cuts this connection, which is the point.
  socket.on("error", () => {});
  socket.write(
    "POST /send HTTP/1.1\r\nhost: x\r\nx-bridge-secret: test-secret\r\ncontent-length: 10\r\n\r\n"
  );
  await sleep(100);
  const started = performance.now();
  await t.bridge.shutdown("test");
  assert.ok(performance.now() - started < 5000);
});
