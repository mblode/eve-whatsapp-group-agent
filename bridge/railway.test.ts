// oxlint-disable no-import-node-test, prefer-importing-vitest-globals -- run via node's built-in test runner (tsx --test), not vitest
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("Railway starts node itself, so SIGTERM reaches the bridge", () => {
  const { deploy } = JSON.parse(
    readFileSync(new URL("railway.json", import.meta.url), "utf-8")
  ) as { deploy: { startCommand: string } };
  // npm and npx exit on SIGTERM without passing it on, which skips shutdown.
  assert.match(deploy.startCommand, /^node .*\bmain\.ts$/u);
});
