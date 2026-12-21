// oxlint-disable no-import-node-test, prefer-importing-vitest-globals -- run via node's built-in test runner (tsx --test), not vitest
import assert from "node:assert/strict";
import { test } from "node:test";

import type { WAVersion } from "@whiskeysockets/baileys";

import { resolveWaVersion } from "./wa-version.js";

const version: WAVersion = [2, 3000, 1];

const recorder = () => {
  const warnings: unknown[] = [];
  return {
    logger: { warn: (...args: unknown[]) => warnings.push(args) },
    warnings,
  };
};

test("uses the version a successful lookup found", async () => {
  const { logger, warnings } = recorder();
  const lookup = () => Promise.resolve({ isLatest: true, version });
  assert.deepEqual(await resolveWaVersion(lookup, logger), version);
  assert.equal(warnings.length, 0);
});

test("says so when the lookup failed instead of passing its pin off as current", async () => {
  const { logger, warnings } = recorder();
  const lookup = () =>
    Promise.resolve({ error: new Error("offline"), isLatest: false, version });
  assert.equal(await resolveWaVersion(lookup, logger), undefined);
  assert.equal(warnings.length, 1);
});

test("a lookup that hangs doesn't hold up the connection", async () => {
  const { logger, warnings } = recorder();
  const { promise } = Promise.withResolvers<never>();
  assert.equal(await resolveWaVersion(() => promise, logger, 20), undefined);
  assert.equal(warnings.length, 1);
});
