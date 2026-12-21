// oxlint-disable no-import-node-test, prefer-importing-vitest-globals -- run via node's built-in test runner (tsx --test), not vitest
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const { deploy } = JSON.parse(
  readFileSync(new URL("railway.json", import.meta.url), "utf-8")
) as { deploy: { drainingSeconds?: number; startCommand: string } };

test("Railway starts node itself, so SIGTERM reaches the bridge", () => {
  // npm and npx exit on SIGTERM without passing it on, which skips shutdown.
  assert.match(deploy.startCommand, /^node .*\bmain\.ts$/u);
});

test("Railway waits long enough for a full shutdown", () => {
  // 8s for replies in progress (SHUTDOWN_DRAIN_MS) and 2s for open requests
  // (SERVER_CLOSE_MS), with some room to save state.
  assert.ok((deploy.drainingSeconds ?? 0) >= 12);
});
