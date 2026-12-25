import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.mjs";

const base = { EUFY_EMAIL: "x@y.z", EUFY_PASSWORD: "pw" };

test("event pre-warm is OFF by default", () => {
  assert.equal(loadConfig(base).cfg.prewarm, false); // → client passes prewarmEvents: []
});

test("BRIDGE_PREWARM=1 turns pre-warm on (SDK default events)", () => {
  assert.equal(loadConfig({ ...base, BRIDGE_PREWARM: "1" }).cfg.prewarm, true);
  assert.equal(loadConfig({ ...base, BRIDGE_PREWARM: "true" }).cfg.prewarm, true);
  assert.equal(loadConfig({ ...base, BRIDGE_PREWARM: "0" }).cfg.prewarm, false);
});

test("the push registration is kept beside the session file", () => {
  const { cfg } = loadConfig({ ...base, EUFY_SESSION: "/app/data/.eufy-session.json" });
  assert.equal(cfg.pushSession, "/app/data/.eufy-fcm.json");
});

test("openudid is left to the SDK unless BRIDGE_OPENUDID is set", () => {
  assert.equal(loadConfig(base).cfg.openudid, undefined);
  assert.equal(loadConfig({ ...base, BRIDGE_OPENUDID: "" }).cfg.openudid, undefined);
  assert.equal(loadConfig({ ...base, BRIDGE_OPENUDID: "abcd1234" }).cfg.openudid, "abcd1234");
});

test("STREAM_FAIL_BACKOFF_MS: default, custom, and 0 to disable", () => {
  assert.equal(loadConfig(base).cfg.streamFailBackoffMs, 30_000);
  assert.equal(loadConfig({ ...base, STREAM_FAIL_BACKOFF_MS: "5000" }).cfg.streamFailBackoffMs, 5_000);
  assert.equal(loadConfig({ ...base, STREAM_FAIL_BACKOFF_MS: "0" }).cfg.streamFailBackoffMs, 0);
});
