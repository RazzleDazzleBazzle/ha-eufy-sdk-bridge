// Instant live view: put a camera's last picture on screen while the camera is still waking up.
//
// A sleeping battery camera needs 10-25s to deliver its first frame, but Home Assistant's RTSP client gives
// up after a fixed 5s. go2rtc cannot answer that client until its ffmpeg has seen a frame, so the first
// attempt at a cold camera always failed. Sending a held picture at once lets go2rtc answer straight away,
// and the live video takes over on the same connection when it arrives.
//
// This is a security camera, so an old picture must never pass for a live one. The held picture is DIMMED,
// it is only shown while the bridge is really trying to open the camera (never during a backoff or an idle
// suspension), for a limited time, and it is kept out of the /snapshot cache (see http-routes.mjs).
//
// The held picture is made from the last keyframe of the previous viewing: re-encoded in the camera's own
// codec as a very short clip (one keyframe plus near-empty frames) that loops cheaply at the full frame
// rate. ffmpeg paces and probes this stream by counting frames, so a slow repeat would stall it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const BUILD_TIMEOUT_MS = 60_000;
const START_CODE = Buffer.from([0, 0, 1]);

/**
 * HEVC end-of-sequence marker, or nothing for H.264. An HEVC keyframe need not reset the picture count, so
 * a decoder rejects a repeated one as a duplicate, and may reject the first live one after a held picture.
 * This tells it that whatever follows is a new sequence.
 */
export const endOfSequence = (codec) => (codec === "hevc" ? Buffer.from([0, 0, 0, 1, 0x48, 0x01]) : Buffer.alloc(0));

/** Yield [startCodeOffset, nalOffset] for each NAL unit in an Annex-B buffer. */
function* nalUnits(buf) {
  for (let i = buf.indexOf(START_CODE); i >= 0; i = buf.indexOf(START_CODE, i + 3))
    yield [i > 0 && buf[i - 1] === 0 ? i - 1 : i, i + 3];
}

/**
 * Look at the head of one access unit: its codec (only knowable from a unit that carries parameter sets),
 * the parameter sets themselves, and whether it is a keyframe. Stops at the first picture slice, so an
 * ordinary frame costs a few bytes of scanning. `codec` is the one already known for this stream, if any.
 */
export function inspectUnit(buf, codec) {
  let setsFrom = -1;
  let setsTo = -1;
  let sawSets = false;
  for (const [start, at] of nalUnits(buf)) {
    if (at >= buf.length) break;
    if (setsFrom >= 0 && setsTo < 0) setsTo = start;
    const h264 = buf[at] & 31;
    const hevc = (buf[at] >> 1) & 63;
    // An HEVC parameter-set header is 0x40/0x42/0x44, which H.264 would read as types 0/2/4 — never an SPS.
    if (!sawSets && (hevc === 32 || hevc === 33) && (buf[at] & 0x81) === 0) codec = "hevc";
    else if (!sawSets && h264 === 7) codec = "h264";
    const isSet = codec === "hevc" ? hevc >= 32 && hevc <= 34 : codec === "h264" && (h264 === 7 || h264 === 8);
    if (isSet) {
      sawSets = true;
      if (setsFrom < 0) setsFrom = start;
      setsTo = -1;
      continue;
    }
    const slice = codec === "hevc" ? hevc < 32 : h264 >= 1 && h264 <= 5;
    if (!slice) continue;
    const key = codec === "hevc" ? hevc >= 16 && hevc <= 21 : codec === "h264" && h264 === 5;
    return { codec, key, sets: sawSets ? buf.subarray(setsFrom, setsTo) : undefined };
  }
  return { codec, key: false, sets: sawSets ? buf.subarray(setsFrom, setsTo < 0 ? undefined : setsTo) : undefined };
}

/** Split a clip encoded with access-unit delimiters into its access units. */
export function splitClip(buf) {
  const starts = [];
  for (const [start, at] of nalUnits(buf)) {
    if ((buf[at] & 31) === 9 || buf[at] === 0x46) starts.push(start); // H.264 AUD (type 9) / HEVC AUD (type 35)
  }
  return starts.map((s, i) => buf.subarray(s, starts[i + 1]));
}

/** ffmpeg arguments turning one keyframe on stdin into the dimmed, loopable clip on stdout. */
export function clipArgs(codec, streamFps) {
  const fps = Math.max(1, Math.round(streamFps));
  const frames = Math.max(1, Math.round(fps / 3)); // a keyframe 3x a second, so a joining viewer waits little
  const dim = "lutyuv=y=16+(val-16)*0.4:u=128+(val-128)*0.4:v=128+(val-128)*0.4";
  const gop = `keyint=${frames}:min-keyint=${frames}:scenecut=0:bframes=0:aud=1:repeat-headers=1`;
  const encoder =
    codec === "hevc"
      ? ["-c:v", "libx265", "-preset", "ultrafast", "-crf", "32", "-x265-params", `${gop}:pools=2:log-level=error`]
      : ["-c:v", "libx264", "-preset", "veryfast", "-crf", "30", "-threads", "2", "-x264-params", gop];
  return [
    ...["-v", "error", "-f", codec, "-r", String(fps), "-i", "pipe:0"],
    ...["-vf", `loop=loop=${frames - 1}:size=1:start=0,${dim},format=yuv420p`, "-frames:v", String(frames)],
    ...[...encoder, "-tune", "zerolatency", "-f", codec, "pipe:1"],
  ];
}

/** Run ffmpeg at the lowest priority with `input` on stdin; resolve with its stdout. */
function runFfmpeg(args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", args, { stdio: ["pipe", "pipe", "pipe"] });
    const out = [];
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), BUILD_TIMEOUT_MS);
    child.on("spawn", () => {
      try {
        os.setPriority(child.pid, 19); // housekeeping: never compete with a live view
      } catch {
        /* not permitted here — run at normal priority */
      }
    });
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => (err = (err + d).slice(-500)));
    child.stdin.on("error", () => {}); // ffmpeg may close stdin once it has its one frame
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new Error(err.trim().split("\n").pop() || `ffmpeg exited with ${code}`));
    });
    child.stdin.end(input);
  });
}

/** Whether instant live view applies to this camera. Also decides its go2rtc input (go2rtc-config.mjs). */
export function instantEnabled(cfg, sn) {
  return Boolean(cfg.streamInstant) && !cfg.streamInstantOffDevices?.has(sn);
}

/**
 * Write `units` to `res` in a loop at `fps` until stop() is called, or `maxMs` passes (then `onExpire`).
 * Ends by itself once the response is gone; skips a beat rather than queueing for a slow reader.
 */
export function playLoop(res, units, { fps, maxMs, onExpire }) {
  const startedAt = Date.now();
  let i = 0;
  let timer = null;
  const stop = () => {
    clearInterval(timer);
    timer = null;
  };
  const beat = () => {
    if (res.destroyed || res.writableEnded) return stop();
    if (maxMs && Date.now() - startedAt >= maxMs) {
      stop();
      return onExpire?.();
    }
    if (!res.writableNeedDrain) res.write(units[i++ % units.length]);
  };
  timer = setInterval(beat, 1000 / fps);
  beat();
  return stop;
}

export function createInstantPicture(ctx) {
  const { cfg, eventImageDir } = ctx;
  const encode = ctx.encodeClip ?? ((keyframe, codec) => runFfmpeg(clipArgs(codec, cfg.streamFps), keyframe));
  const clips = new Map(); // sn -> { codec, units }
  let building = Promise.resolve(); // one encode at a time

  const fileFor = (sn) => path.join(eventImageDir, `last-live-${sn}.bin`);
  const parse = (buf) => {
    const units = splitClip(buf);
    const first = units.length ? inspectUnit(units[0]) : undefined;
    return first?.key ? { codec: first.codec, units } : undefined;
  };

  /** The held picture for a camera, or undefined when it is switched off or was never watched. */
  async function loadHeldPicture(sn) {
    if (!instantEnabled(cfg, sn)) return undefined;
    if (!clips.has(sn)) {
      const buf = await fs.promises.readFile(fileFor(sn)).catch(() => undefined);
      const clip = buf && parse(buf);
      if (clip && !clips.has(sn)) clips.set(sn, clip);
    }
    return clips.get(sn);
  }

  /** Drop a held picture that no longer matches the camera (its codec setting changed). */
  async function forgetHeldPicture(sn) {
    clips.delete(sn);
    await fs.promises.rm(fileFor(sn), { force: true }).catch(() => {});
  }

  /** Turn the last keyframe of a finished viewing into the picture held for the next one. Best-effort. */
  function saveHeldPicture(sn, keyframe, codec) {
    if (!instantEnabled(cfg, sn)) return building;
    building = building.then(async () => {
      const t0 = Date.now();
      try {
        const buf = await encode(keyframe, codec);
        const clip = parse(buf);
        if (!clip) throw new Error("encoder returned no usable picture");
        clips.set(sn, clip);
        const tmp = `${fileFor(sn)}.tmp`;
        await fs.promises.writeFile(tmp, buf, { mode: 0o600 });
        await fs.promises.rename(tmp, fileFor(sn));
        ctx.eventLog(`/stream ${sn} → picture held for the next live view (${buf.length}B, ${Date.now() - t0}ms)`);
      } catch (e) {
        ctx.eventLog(`/stream ${sn} → could not prepare the next instant picture: ${e?.message ?? e}`);
      }
    });
    return building;
  }

  return { loadHeldPicture, forgetHeldPicture, saveHeldPicture };
}
