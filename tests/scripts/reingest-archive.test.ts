import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

const run = promisify(execFile);

describe("reingest-archive", () => {
  it("asks for up to the bridge's own limit of 2000 messages", async () => {
    const requested: string[] = [];
    const server = createServer((req, res) => {
      requested.push(req.url ?? "");
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({ messages: [{ n: "Sam", s: "1", t: 1, x: "a" }] })
      );
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    try {
      await run(
        process.execPath,
        "scripts/reingest-archive.ts --group 1@g.us --n 9000 --merge --dry-run".split(
          " "
        ),
        {
          env: {
            ...process.env,
            BRIDGE_URL: `http://127.0.0.1:${port}`,
            WHATSAPP_BRIDGE_SECRET: "test-secret",
          },
        }
      );
    } finally {
      server.close();
    }
    expect(requested).toStrictEqual(["/messages?group=1%40g.us&n=2000"]);
  });
});
