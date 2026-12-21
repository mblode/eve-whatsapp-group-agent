// oxlint-disable no-import-node-test, prefer-importing-vitest-globals -- run via node's built-in test runner (tsx --test), not vitest
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { downloadCapped } from "./media-download.js";

const limits = { maxBytes: 10, timeoutMs: 1000 };

test("downloadCapped returns the whole file when it is within the cap", async () => {
  const stream = Readable.from([Buffer.from("hello "), Buffer.from("you")]);
  const buf = await downloadCapped(() => Promise.resolve(stream), limits);
  assert.equal(String(buf), "hello you");
});

test("downloadCapped stops reading once the file is over the cap", async () => {
  let chunks = 0;
  const endless = Readable.from(
    (function* endless() {
      while (chunks < 1000) {
        chunks += 1;
        yield Buffer.alloc(4);
      }
    })()
  );
  const buf = await downloadCapped(() => Promise.resolve(endless), limits);
  assert.equal(buf, null);
  assert.ok(chunks < 1000);
  assert.ok(endless.destroyed);
});

test("downloadCapped gives up on a download that stalls", async () => {
  const stalled = new Readable({ read() {} });
  await assert.rejects(
    downloadCapped(() => Promise.resolve(stalled), {
      maxBytes: 10,
      timeoutMs: 20,
    }),
    /media download timed out/u
  );
  assert.ok(stalled.destroyed);
});

test("downloadCapped closes a download that only opens after the deadline", async () => {
  const late = new Readable({ read() {} });
  const opened = Promise.withResolvers<Readable>();
  await assert.rejects(
    downloadCapped(() => opened.promise, { maxBytes: 10, timeoutMs: 20 }),
    /media download timed out/u
  );
  opened.resolve(late);
  await setImmediate();
  assert.ok(late.destroyed);
});
