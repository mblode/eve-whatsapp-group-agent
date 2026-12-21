// oxlint-disable no-import-node-test, prefer-importing-vitest-globals -- run via node's built-in test runner (tsx --test), not vitest
import assert from "node:assert/strict";
import { once } from "node:events";
import { connect } from "node:net";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";

import { startServer } from "./server.js";
import type { StartServerArgs } from "./server.js";

const SECRET = "test-secret";

let port = 0;
let server: ReturnType<typeof startServer>;

const silent = () => {
  // silenced in tests
};

before(async () => {
  server = startServer({
    logger: {
      debug: silent,
      error: silent,
      info: silent,
      warn: silent,
    } as unknown as StartServerArgs["logger"],
    onSend: () => Promise.resolve({ sent: true }),
    port: 0,
    secret: SECRET,
    store: {} as StartServerArgs["store"],
  });
  await once(server, "listening");
  ({ port } = server.address() as AddressInfo);
});

after(() => {
  server.close();
});

/** Send a request line verbatim; `fetch` would normalise the target first. */
const rawGet = async (target: string): Promise<string> => {
  const socket = connect(port, "127.0.0.1");
  socket.write(
    `GET ${target} HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n`
  );
  let response = "";
  for await (const chunk of socket) {
    response += String(chunk);
  }
  return response;
};

const post = (route: string, body: string) =>
  fetch(`http://127.0.0.1:${port}${route}`, {
    body,
    headers: { "x-bridge-secret": SECRET },
    method: "POST",
  });

test("an unparseable request target is a 400, and the server survives it", async () => {
  assert.match(await rawGet("//"), /^HTTP\/1\.1 400 /u);
  const health = await fetch(`http://127.0.0.1:${port}/health`);
  assert.equal(health.status, 200);
});

test("an oversized body gets its 413 rather than a reset connection", async () => {
  const res = await post("/send", "x".repeat(2 * 1024 * 1024));
  assert.equal(res.status, 413);
  assert.deepEqual(await res.json(), { error: "request body too large" });
});

test("a body that isn't a JSON object is a 400, not a 500", async () => {
  const malformed = await post("/send", "{not json");
  assert.equal(malformed.status, 400);
  const notAnObject = await post("/send", "null");
  assert.equal(notAnObject.status, 400);
});
