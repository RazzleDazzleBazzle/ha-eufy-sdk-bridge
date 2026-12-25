// Repeated failed /stream opens must stop waking a camera that isn't connecting, without punishing the
// single failed cold start that is routine on a battery camera. See stream-idle.mjs + http-routes.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createStreamIdle } from "../src/stream-idle.mjs";
import { createHttpHandler } from "../src/http-routes.mjs";
import { createState } from "../src/state.mjs";
import { loadConfig, STREAM_FAIL_BACKOFF_MAX_MS as MAX } from "../src/config.mjs";

const SN = "CAM1";

function build(t, env = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const ctx = {
    ...loadConfig({ EUFY_EMAIL: "x@y.z", EUFY_PASSWORD: "pw", STREAM_RECONNECT_GRACE_MS: "0", ...env }),
    state: createState(),
    eufy: {},
    eventLog() {},
    broadcast() {},
  };
  ctx.state.flags.ready = true;
  Object.assign(ctx, createStreamIdle(ctx));
  return ctx;
}

test("the first failure is free; from the second the wait doubles up to the cap", (t) => {
  const idle = build(t);
  idle.noteStreamFailure(SN);
  assert.equal(idle.streamBackoffMs(SN), 0);
  for (const expected of [30_000, 60_000, 120_000, 240_000, MAX, MAX]) {
    idle.noteStreamFailure(SN);
    assert.equal(idle.streamBackoffMs(SN), expected);
    t.mock.timers.tick(expected);
    assert.equal(idle.streamBackoffMs(SN), 0, "one attempt is allowed once the wait has passed");
  }
});

test("video, a detection, or a long quiet spell each clear the run", (t) => {
  const idle = build(t);
  const failTwice = () => (idle.noteStreamFailure(SN), idle.noteStreamFailure(SN));
  failTwice();
  idle.noteStreamOpened(SN);
  assert.equal(idle.streamBackoffMs(SN), 0);
  failTwice();
  idle.noteDetection(SN);
  assert.equal(idle.streamBackoffMs(SN), 0);
  failTwice();
  t.mock.timers.tick(30_000 + MAX + 1);
  idle.noteStreamFailure(SN);
  assert.equal(idle.streamBackoffMs(SN), 0, "an unrelated failure much later is a first failure again");
});

test("STREAM_FAIL_BACKOFF_MS=0 disables it", (t) => {
  const idle = build(t, { STREAM_FAIL_BACKOFF_MS: "0" });
  for (let i = 0; i < 5; i++) idle.noteStreamFailure(SN);
  assert.equal(idle.streamBackoffMs(SN), 0);
});

/** Drive the real /stream route; `openReadable` supplies each open's outcome. */
function route(ctx, openReadable) {
  const seen = { opens: 0, drops: 0 };
  ctx.dropStreamClient = () => void seen.drops++;
  ctx.streamClientFor = async () => ({
    getDevice: async () => ({ camera: () => ({ openReadable: async () => (seen.opens++, openReadable()) }) }),
  });
  const handler = createHttpHandler(ctx);
  const pull = async () => {
    const req = Object.assign(new EventEmitter(), { url: `/stream/${SN}`, headers: { host: "x" } });
    const res = new PassThrough();
    res.on("error", () => {});
    res.writeHead = (code) => (res.code = code);
    await handler(req, res);
    return { req, res };
  };
  return { seen, pull };
}

test("a camera that keeps refusing is left asleep, and its dead client is dropped each time", async (t) => {
  const { seen, pull } = route(build(t), () => {
    throw new Error("P2P connect timeout");
  });
  assert.equal((await pull()).res.code, 502);
  assert.equal((await pull()).res.code, 502);
  assert.equal((await pull()).res.code, 503);
  assert.deepEqual(seen, { opens: 2, drops: 2 }, "the third pull never reached the camera");
});

test("a feed that dies before any video counts as a failed open", async (t) => {
  const ctx = build(t);
  let feed;
  const { seen, pull } = route(ctx, () => (feed = new PassThrough()));
  for (let i = 0; i < 2; i++) {
    await pull();
    feed.destroy(new Error("warm-up timeout"));
    await new Promise((r) => setImmediate(r));
  }
  assert.ok(ctx.streamBackoffMs(SN) > 0);
  assert.equal(seen.drops, 2);
});

test("neither a viewer leaving early nor a drop after video counts as a failed open", async (t) => {
  const ctx = build(t);
  let feed;
  const { seen, pull } = route(ctx, () => (feed = new PassThrough()));
  const { req } = await pull();
  req.emit("close"); // left before any video
  await new Promise((r) => setImmediate(r));
  await pull();
  feed.write("video");
  await new Promise((r) => setImmediate(r));
  feed.destroy(new Error("P2P dropped"));
  await new Promise((r) => setImmediate(r));
  assert.equal(ctx.state.streamBackoff.size, 0);
  assert.equal(seen.drops, 0);
});
