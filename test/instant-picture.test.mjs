// Instant live view: a dimmed held picture until live video arrives (src/instant-picture.mjs + /stream).
// Units are tiny synthetic Annex-B buffers; the real ffmpeg encode is replaced through ctx.encodeClip.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import assert from "node:assert/strict";

import { go2rtcSourceUrl } from "../go2rtc-config.mjs";
import { loadConfig } from "../src/config.mjs";
import { createHttpHandler } from "../src/http-routes.mjs";
import { clipArgs, createInstantPicture, inspectUnit, splitClip } from "../src/instant-picture.mjs";
import { createState } from "../src/state.mjs";
import { createStreamIdle } from "../src/stream-idle.mjs";

const nal = (...bytes) => Buffer.from([0, 0, 0, 1, ...bytes]);
const text = (s) => [...Buffer.from(s)];
const H264 = {
  aud: nal(0x09, 0x10),
  sets: Buffer.concat([nal(0x67, 1, 2), nal(0x68, 3)]),
  key: (s) => nal(0x65, ...text(s)),
  delta: (s) => nal(0x41, ...text(s)),
};
const HEVC = {
  aud: nal(0x46, 1, 0x10),
  sets: Buffer.concat([nal(0x40, 1), nal(0x42, 1), nal(0x44, 1)]),
  key: (s) => nal(0x26, 1, ...text(s)),
};
const HELD = Buffer.concat([H264.aud, H264.sets, H264.key("HELD"), H264.aud, H264.delta("held2")]);

test("inspectUnit reads codec, keyframe and parameter sets for both codecs", () => {
  for (const [codec, c] of Object.entries({ h264: H264, hevc: HEVC })) {
    const seen = inspectUnit(Buffer.concat([c.aud, c.sets, c.key("x")]));
    assert.equal(seen.codec, codec);
    assert.equal(seen.key, true);
    assert.deepEqual(seen.sets, c.sets);
    // A later keyframe without parameter sets is still recognised once the codec is known.
    assert.deepEqual(inspectUnit(c.key("x"), codec), { codec, key: true, sets: undefined });
  }
  assert.equal(inspectUnit(H264.delta("x"), "h264").key, false);
  assert.equal(inspectUnit(nal(0x02, 1, 9), "hevc").key, false);
  assert.deepEqual(inspectUnit(Buffer.from("not video")), { codec: undefined, key: false, sets: undefined });
});

test("splitClip cuts at access-unit delimiters without losing bytes", () => {
  const units = splitClip(HELD);
  assert.equal(units.length, 2);
  assert.deepEqual(Buffer.concat(units), HELD);
});

test("the clip is dimmed and encoded in the camera's own codec", () => {
  assert.match(clipArgs("h264", 15).join(" "), /-f h264 .*lutyuv=y=16\+\(val-16\)\*0\.4.*libx264.*-f h264 pipe:1/);
  assert.match(clipArgs("hevc", 15).join(" "), /-f hevc .*lutyuv=.*libx265.*-f hevc pipe:1/);
});

test("the switches pick each camera's go2rtc input", () => {
  const cfg = (env) => loadConfig({ EUFY_EMAIL: "a", EUFY_PASSWORD: "b", ...env }).cfg;
  assert.match(go2rtcSourceUrl(cfg({}), "A"), /#input=bridge_instant$/);
  assert.match(go2rtcSourceUrl(cfg({ STREAM_INSTANT: "0" }), "A"), /#input=bridge_input$/);
  const some = cfg({ STREAM_INSTANT_OFF_DEVICES: "A" });
  assert.match(go2rtcSourceUrl(some, "A"), /#input=bridge_input$/);
  assert.match(go2rtcSourceUrl(some, "B"), /#input=bridge_instant$/);
  assert.equal(cfg({ STREAM_INSTANT_MAX_MS: "0" }).streamInstantMaxMs, 0);
});

/** A real HTTP server around the real handler, with a camera whose video the test pushes by hand. */
async function setup(t, { env = {}, held = HELD } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "instant-"));
  const config = loadConfig({
    EUFY_EMAIL: "x@y.z",
    EUFY_PASSWORD: "pw",
    EUFY_SESSION: path.join(dir, "s.json"),
    ...env,
  });
  const s = { opens: 0, feeds: [], frameGrabs: 0, encoded: [], dir, log: [] };
  const ctx = {
    ...config,
    state: createState(),
    eufy: {},
    broadcast() {},
    authStatus: () => ({ state: "ok" }),
    eventLog: (m) => s.log.push(m),
    fetchImpl: async () => {
      s.frameGrabs++;
      return { ok: true, arrayBuffer: async () => Buffer.from("jpeg") };
    },
    encodeClip: async (keyframe, codec) => {
      s.encoded.push({ keyframe, codec });
      return HELD;
    },
    streamClientFor: async () => ({
      getDevice: async () => ({
        camera: () => ({
          openReadable: async () => {
            s.opens++;
            if (s.failOpen) throw new Error("camera offline");
            s.feeds.push(new PassThrough());
            return s.feeds.at(-1);
          },
        }),
      }),
    }),
  };
  ctx.state.flags.ready = true;
  Object.assign(ctx, createStreamIdle(ctx), createInstantPicture(ctx));
  s.ctx = ctx;
  s.file = path.join(dir, "last-live-CAM1.bin");
  if (held) fs.writeFileSync(s.file, held);
  const server = http.createServer(createHttpHandler(ctx)).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    for (const f of s.feeds) f.destroy(); // also clears any reconnect-window timer
    await new Promise((r) => setTimeout(r, 20)); // let the last picture save finish before the folder goes
    fs.rmSync(dir, { recursive: true, force: true });
  });
  s.view = () => {
    const v = { data: Buffer.alloc(0), ended: false };
    v.req = http.get({ port: server.address().port, path: "/stream/CAM1", agent: false }, (res) => {
      v.status = res.statusCode;
      res.on("data", (d) => (v.data = Buffer.concat([v.data, d])));
      res.on("error", () => {});
      res.on("close", () => (v.ended = true));
    });
    v.req.on("error", () => (v.ended = true));
    v.has = (str) => v.data.includes(str);
    return v;
  };
  return s;
}

async function until(cond, what) {
  for (let i = 0; i < 300; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
}
const LIVE_KEY = Buffer.concat([H264.sets, H264.key("LIVE")]);

test("a sleeping camera shows the held picture at once, repeating, then switches to live", async (t) => {
  const s = await setup(t);
  const v = s.view();
  await until(() => v.data.toString("latin1").split("HELD").length > 3, "a repeating held picture");
  assert.equal(v.status, 200);
  assert.equal(s.opens, 1, "the camera is being woken meanwhile");

  s.feeds[0].write(LIVE_KEY);
  await until(() => v.has("LIVE"), "live video");
  s.feeds[0].write(H264.delta("next"));
  await until(() => v.has("next"), "the following frame");
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(v.data.lastIndexOf("HELD") < v.data.indexOf("LIVE"), "no held picture after live video began");
});

test("a held picture is never taken as a fresh snapshot", async (t) => {
  const s = await setup(t);
  const v = s.view();
  await until(() => v.has("HELD"), "the held picture");
  s.feeds[0].write(LIVE_KEY);
  await until(() => v.has("LIVE"), "live video");
  assert.equal(s.frameGrabs, 0, "not while go2rtc may still be passing the held picture on");
  await until(() => s.frameGrabs === 1, "the delayed snapshot");
});

test("a camera that never wakes ends the connection instead of showing an old picture forever", async (t) => {
  const s = await setup(t, { env: { STREAM_INSTANT_MAX_MS: "300" } });
  const v = s.view();
  await until(() => v.has("HELD"), "the held picture");
  await until(() => v.ended, "the connection to end");
});

test("a failed open behind the held picture ends the connection and counts as a failure", async (t) => {
  const s = await setup(t);
  s.failOpen = true;
  const v = s.view();
  await until(() => v.ended, "the connection to end");
  assert.equal(s.ctx.state.streamBackoff.get("CAM1").streak, 1);

  await until(() => s.view() && s.ctx.state.streamBackoff.get("CAM1").streak === 2, "a second failure");
  const refused = s.view();
  await until(() => refused.status, "an answer");
  assert.equal(refused.status, 503, "no held picture while the bridge is not even trying the camera");
});

test("a camera watched for the first time behaves as before, and its picture is held for next time", async (t) => {
  const s = await setup(t, { held: null, env: { STREAM_RECONNECT_GRACE_MS: "0" } });
  const v = s.view();
  await until(() => s.feeds.length === 1, "the open");
  s.feeds[0].write(LIVE_KEY);
  s.feeds[0].write(H264.key("LATER")); // no parameter sets of its own
  await until(() => v.has("LATER"), "live video");
  v.req.destroy();
  await until(() => fs.existsSync(s.file), "the saved picture");
  assert.equal(s.encoded.length, 1, "one encode per viewing");
  assert.deepEqual(s.encoded[0], { keyframe: Buffer.concat([H264.sets, H264.key("LATER")]), codec: "h264" });
  assert.equal(fs.statSync(s.file).mode & 0o777, 0o600);
});

test("a quick reconnect gets moving live video, starting from a complete keyframe", async (t) => {
  const s = await setup(t);
  const first = s.view();
  await until(() => s.feeds.length === 1, "the open");
  s.feeds[0].write(LIVE_KEY);
  await until(() => first.has("LIVE"), "live video");
  first.req.destroy();
  await until(() => s.ctx.state.pendingTeardown.has("CAM1"), "the reconnect window");
  // The kept-warm feed must keep flowing with nobody attached, or it goes stale.
  s.feeds[0].write(H264.key("WARM"));
  await until(() => s.feeds[0].readableLength === 0 && s.feeds[0].readableFlowing, "the warm feed to drain");

  const again = s.view();
  await until(() => again.has("WARM"), "the newest live keyframe");
  assert.ok(again.data.subarray(0, H264.sets.length).equals(H264.sets), "starts with the parameter sets");
  s.feeds[0].write(H264.delta("orphan"));
  s.feeds[0].write(H264.key("FRESH"));
  await until(() => again.has("FRESH"), "live video from the next keyframe");
  assert.equal(again.has("orphan"), false, "frames that cannot be decoded yet are not sent");
  assert.equal(again.has("HELD"), false, "no old picture when live video is already available");
  assert.equal(s.opens, 1);
});

test("a second viewer waiting for a keyframe still gets it when the first viewer leaves", async (t) => {
  const s = await setup(t);
  const a = s.view();
  await until(() => s.feeds.length === 1, "the open");
  s.feeds[0].write(LIVE_KEY);
  await until(() => a.has("LIVE"), "live video");
  const b = s.view();
  await until(() => b.has("LIVE"), "the current keyframe");
  a.req.destroy();
  await until(() => s.ctx.state.activeStreams.get("CAM1").consumers.size === 1, "the first viewer to leave");
  s.feeds[0].write(H264.key("FRESH"));
  await until(() => b.has("FRESH"), "live video");
});

test("a camera whose video format changed drops the saved picture and retries clean", async (t) => {
  const s = await setup(t);
  const v = s.view();
  await until(() => v.has("HELD"), "the held picture");
  s.feeds[0].write(Buffer.concat([HEVC.sets, HEVC.key("LIVE")]));
  await until(() => v.ended, "the connection to end");
  await until(() => !fs.existsSync(s.file), "the saved picture to go");
  const again = s.view();
  await until(() => again.has("LIVE"), "live video in the new format");
  assert.equal(again.has("HELD"), false);
});

test("switched off: no held picture, and nothing is saved", async (t) => {
  const s = await setup(t, { env: { STREAM_INSTANT: "0", STREAM_RECONNECT_GRACE_MS: "0" } });
  const v = s.view();
  await until(() => s.feeds.length === 1, "the open");
  s.feeds[0].write(LIVE_KEY);
  await until(() => v.has("LIVE"), "live video");
  assert.equal(v.has("HELD"), false);
  v.req.destroy();
  await until(() => s.feeds[0].destroyed, "the feed to close");
  assert.equal(s.encoded.length, 0);
});

test("a retry after the camera connection died opens a new one instead of reusing the dead one", async (t) => {
  const s = await setup(t);
  const v = s.view();
  await until(() => v.has("HELD") && s.feeds.length === 1, "the open");
  s.feeds[0].destroy(new Error("camera never answered"));
  await until(() => v.ended, "the connection to end");
  await new Promise((r) => setTimeout(r, 50)); // let the server notice the closed request too
  assert.equal(s.ctx.state.pendingTeardown.size, 0, "a dead feed is not kept for a reconnect");

  const again = s.view();
  await until(() => s.opens === 2, "a second open");
  s.feeds[1].write(LIVE_KEY);
  await until(() => again.has("LIVE"), "live video");
});

test("frames sent before the first keyframe are not passed on, with or without a held picture", async (t) => {
  for (const held of [HELD, null]) {
    const s = await setup(t, { held });
    const v = s.view();
    await until(() => s.feeds.length === 1, "the open");
    s.feeds[0].write(H264.delta("orphan1"));
    s.feeds[0].write(H264.delta("orphan2"));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(s.frameGrabs, 0, "no snapshot before there is a live picture");
    s.feeds[0].write(LIVE_KEY);
    s.feeds[0].write(H264.delta("next"));
    await until(() => v.has("next"), "live video");
    assert.equal(v.has("orphan"), false, "undecodable frames reached the viewer");
    if (!held) assert.ok(v.data.equals(Buffer.concat([LIVE_KEY, H264.delta("next")])), "starts at the keyframe");
  }
});
