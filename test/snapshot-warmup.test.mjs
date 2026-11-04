// Periodic /snapshot cache: a staggered sweep across every camera, piggybacking on a fresher
// "Last event" image when one exists, skipping a camera someone's actively streaming, and otherwise
// falling back to a live P2P pull — see src/snapshot-warmup.mjs for the full rationale.
//
// Failure-streak/alert/auto-reset behaviour lives in live-pull-health.mjs now (shared with a direct
// /snapshot request) and is tested there — this file only checks that a live pull's outcome is reported
// to ctx.recordLiveAttempt correctly, not the tracking logic itself.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import { loadConfig } from "../src/config.mjs";
import { createState } from "../src/state.mjs";
import { createSnapshotWarmup } from "../src/snapshot-warmup.mjs";

const CAM1 = { sn: "CAM1", stream: "/stream/CAM1" };
const CAM2 = { sn: "CAM2", stream: "/stream/CAM2" };
const NOT_A_CAM = { sn: "SENSOR1", stream: undefined };

function jpeg(tag) {
  // Content doesn't matter to this module — just something distinguishable per call.
  return Buffer.from(`jpeg:${tag}`);
}

async function buildCtx({
  devices = [CAM1, CAM2],
  overrides = {},
  liveJpegFor = (sn) => jpeg(sn),
  snapshotLiveImpl,
} = {}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "snapshot-warmup-"));
  const config = loadConfig({
    EUFY_EMAIL: "x@y.z",
    EUFY_PASSWORD: "pw",
    SNAPSHOT_WARM_STAGGER_MS: "0", // no test needs the real delay; staggering itself isn't timing-sensitive here
    ...overrides,
  });
  const state = createState();
  // Mirrors what deviceList() itself would have populated on the last real fetch (boot, or an HA
  // devices.list poll) — the sweep now reads this instead of fetching its own fresh list.
  state.cameraTargets = devices.filter((d) => d.stream).map((d) => d.sn);
  const liveCalls = [];
  const liveAttempts = []; // [sn, ok, error] as reported to ctx.recordLiveAttempt
  const logs = [];
  const ctx = {
    ...config,
    eventImageDir: tmpDir,
    state,
    eventLog: (msg) => logs.push(msg),
    recordLiveAttempt: (sn, ok, error) => liveAttempts.push([sn, ok, error]),
    eufy: {
      getDevice: async (sn) => ({
        camera: () => ({
          snapshotLive:
            snapshotLiveImpl ??
            (async () => {
              liveCalls.push(sn);
              return { jpeg: liveJpegFor(sn) };
            }),
        }),
      }),
    },
  };
  Object.assign(ctx, createSnapshotWarmup(ctx));
  return { ctx, state, liveCalls, liveAttempts, logs, tmpDir };
}

test("does nothing when the feature is off (no interval configured)", async () => {
  const { ctx, state, liveCalls } = await buildCtx();
  await ctx.snapshotWarmupTick();
  assert.equal(liveCalls.length, 0);
  assert.equal(state.snapshotCache.size, 0);
});

test("warms every camera via a live pull, skipping non-camera devices", async () => {
  const { ctx, state, liveCalls } = await buildCtx({
    devices: [CAM1, CAM2, NOT_A_CAM],
    overrides: { SNAPSHOT_WARM_INTERVAL_MIN: "30" },
  });
  await ctx.snapshotWarmupTick();
  assert.deepEqual(liveCalls.sort(), ["CAM1", "CAM2"]);
  assert.deepEqual(state.snapshotCache.get("CAM1").jpeg, jpeg("CAM1"));
  assert.deepEqual(state.snapshotCache.get("CAM2").jpeg, jpeg("CAM2"));
});

test("honours an explicit device allowlist", async () => {
  const { ctx, liveCalls } = await buildCtx({
    overrides: { SNAPSHOT_WARM_INTERVAL_MIN: "30", SNAPSHOT_WARM_DEVICES: "CAM1" },
  });
  await ctx.snapshotWarmupTick();
  assert.deepEqual(liveCalls, ["CAM1"]);
});

test("skips a camera someone is actively streaming right now", async () => {
  const { ctx, state, liveCalls } = await buildCtx({ overrides: { SNAPSHOT_WARM_INTERVAL_MIN: "30" } });
  state.activeStreams.set("CAM1", { feed: {}, startedAt: Date.now(), consumers: new Set() });
  await ctx.snapshotWarmupTick();
  assert.deepEqual(liveCalls, ["CAM2"]);
  assert.equal(state.snapshotCache.has("CAM1"), false);
});

test("never live-pulls a SNAPSHOT_NO_LIVE_DEVICES camera, even on its scheduled turn", async () => {
  const { ctx, state, liveCalls } = await buildCtx({
    overrides: { SNAPSHOT_WARM_INTERVAL_MIN: "30", SNAPSHOT_NO_LIVE_DEVICES: "CAM1" },
  });
  await ctx.snapshotWarmupTick();
  assert.deepEqual(liveCalls, ["CAM2"], "CAM1 skipped entirely — no live pull, only CAM2's normal one");
  assert.equal(state.snapshotCache.has("CAM1"), false, "nothing to adopt, so the no-live camera's cache stays empty");
});

test("a no-live camera still gets the free piggyback from a fresher last-event image", async (t) => {
  const { ctx, state, liveCalls, tmpDir } = await buildCtx({
    devices: [CAM1],
    overrides: { SNAPSHOT_WARM_INTERVAL_MIN: "30", SNAPSHOT_NO_LIVE_DEVICES: "CAM1" },
  });
  await fs.writeFile(path.join(tmpDir, "last-event-CAM1.jpg"), jpeg("event"));
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

  await ctx.snapshotWarmupTick();

  assert.equal(liveCalls.length, 0);
  assert.deepEqual(state.snapshotCache.get("CAM1").jpeg, jpeg("event"));
});

test("adopts a fresher last-event image instead of paying for a live pull", async (t) => {
  const { ctx, state, liveCalls, tmpDir } = await buildCtx({
    devices: [CAM1],
    overrides: { SNAPSHOT_WARM_INTERVAL_MIN: "30" },
  });
  await fs.writeFile(path.join(tmpDir, "last-event-CAM1.jpg"), jpeg("event"));
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

  await ctx.snapshotWarmupTick();

  assert.equal(liveCalls.length, 0, "no live pull — the event image covered it");
  assert.deepEqual(state.snapshotCache.get("CAM1").jpeg, jpeg("event"));
});

test("does NOT re-adopt the same last-event image on every sweep, and re-warms live once it's stale", async (t) => {
  const { ctx, state, liveCalls, tmpDir } = await buildCtx({
    devices: [CAM1],
    overrides: { SNAPSHOT_WARM_INTERVAL_MIN: "30" },
  });
  const file = path.join(tmpDir, "last-event-CAM1.jpg");
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

  // Cache already holds something NEWER than the (stale) event file — must ignore it and fall through
  // to a live pull, not adopt something older than what it already has.
  await fs.writeFile(file, jpeg("stale-event"));
  const staleStat = await fs.stat(file);
  state.snapshotCache.set("CAM1", { jpeg: jpeg("already-fresher"), capturedAt: staleStat.mtimeMs + 10_000 });

  await ctx.snapshotWarmupTick();

  assert.deepEqual(liveCalls, ["CAM1"], "the stale event file was ignored, so it fell through to a live pull");
  assert.deepEqual(state.snapshotCache.get("CAM1").jpeg, jpeg("CAM1"), "live result wins over the stale file");
});

test("reports a successful live pull to recordLiveAttempt", async () => {
  const { ctx, liveAttempts } = await buildCtx({
    devices: [CAM1],
    overrides: { SNAPSHOT_WARM_INTERVAL_MIN: "30" },
  });
  await ctx.snapshotWarmupTick();
  assert.deepEqual(liveAttempts, [["CAM1", true, undefined]]);
});

test("logs a successful live pull, so the log shows when each camera was actually streamed", async () => {
  const { ctx, logs } = await buildCtx({
    devices: [CAM1],
    overrides: { SNAPSHOT_WARM_INTERVAL_MIN: "30" },
  });
  await ctx.snapshotWarmupTick();
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^snapshot warm-up: CAM1 live pull ok \(\d+ms, \d+B\)$/);
});

test("logs a retained result as retained, not as a genuine live pull", async () => {
  const { ctx, logs } = await buildCtx({
    devices: [CAM1],
    overrides: { SNAPSHOT_WARM_INTERVAL_MIN: "30" },
    snapshotLiveImpl: async () => ({ jpeg: jpeg("stale"), retained: true }),
  });
  await ctx.snapshotWarmupTick();
  assert.match(logs[0], /^snapshot warm-up: CAM1 live pull retained /);
});

test("reports a failed live pull to recordLiveAttempt, with the error", async () => {
  const boom = new Error("boom");
  const { ctx, liveAttempts } = await buildCtx({
    devices: [CAM1],
    overrides: { SNAPSHOT_WARM_INTERVAL_MIN: "30" },
    snapshotLiveImpl: async () => {
      throw boom;
    },
  });
  await ctx.snapshotWarmupTick();
  assert.deepEqual(liveAttempts, [["CAM1", false, boom]]);
});

test("a piggyback or skipped camera reports no live attempt at all", async (t) => {
  const { ctx, liveAttempts, tmpDir } = await buildCtx({
    devices: [CAM1],
    overrides: { SNAPSHOT_WARM_INTERVAL_MIN: "30" },
  });
  await fs.writeFile(path.join(tmpDir, "last-event-CAM1.jpg"), jpeg("event"));
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

  await ctx.snapshotWarmupTick();

  assert.equal(liveAttempts.length, 0, "piggyback never touched the live-pull path");
});

test("a retained (SDK fallback) live result is NOT cached as fresh, and counts as a failed attempt", async () => {
  const { ctx, state, liveAttempts } = await buildCtx({
    devices: [CAM1],
    overrides: { SNAPSHOT_WARM_INTERVAL_MIN: "30" },
    snapshotLiveImpl: async () => ({ jpeg: jpeg("stale-retained"), retained: true }),
  });
  state.snapshotCache.set("CAM1", { jpeg: jpeg("already-fresher"), capturedAt: Date.now() });

  await ctx.snapshotWarmupTick();

  assert.deepEqual(
    state.snapshotCache.get("CAM1").jpeg,
    jpeg("already-fresher"),
    "a retained result must not overwrite whatever was already cached",
  );
  assert.equal(liveAttempts.length, 1);
  assert.equal(liveAttempts[0][0], "CAM1");
  assert.equal(liveAttempts[0][1], false, "retained counts as a failed attempt, not a success");
});
