// Environment → the immutable config + constants the whole bridge reads. Side-effect free (no mkdir,
// no process.exit) so it can be imported from tests; server.mjs owns the startup guards.
import path from "node:path";

export const SCHEMA_VERSION = 1; // bump on any breaking protocol change so an old frontend fails loudly

const truthy = (v) => /^(1|true|yes|on)$/i.test(String(v ?? ""));

/** Comma-separated device serials → a Set, or undefined when unset (meaning "no restriction"). */
const snList = (v) =>
  v
    ? new Set(
        v
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      )
    : undefined;

/** The SDK event names broadcast to every connected WS client. */
export const FORWARDED_EVENTS = [
  "motion",
  "personDetected",
  "strangerDetected",
  "doorbellPress",
  "petDetection",
  "packageDelivered",
  "packageTaken",
  "packageStranded",
  "soundDetected",
  "cryingDetected",
  "vehicleDetected",
  "dogDetected",
  "armingModeChanged",
  "alarm",
  "lockState",
  "contactState",
  "batteryLevel",
  "batteryAlert",
  "ptzNotify",
  "smartLightState",
];

// The "something happened" pushes (not battery/arming/state changes) — these keep a camera's live
// feed warm and reset the battery rtspStream idle clock (see stream-idle.mjs).
export const DETECTION_EVENTS = new Set([
  "motion",
  "personDetected",
  "strangerDetected",
  "petDetection",
  "vehicleDetected",
  "dogDetected",
  "doorbellPress",
  "packageDelivered",
  "packageTaken",
  "packageStranded",
  "soundDetected",
  "cryingDetected",
]);

export const PUSH_STALL_MS = 5 * 60_000; // push down (or never up) this long ⇒ events are dead ⇒ recover
export const SUSPEND_RELEASE_MS = 30_000; // no /stream pull this long while suspended ⇒ nobody's watching
export const STREAM_FAIL_BACKOFF_MAX_MS = 5 * 60_000; // cap on the doubling wait after repeated failed opens

/**
 * Parse the environment into the config + derived constants. `dbg` is a no-op unless BRIDGE_DEBUG is on.
 * BRIDGE_DEBUG=1 logs each WS command + control timing + P2P lifecycle; BRIDGE_DEBUG_P2P=1 additionally
 * routes the SDK's raw per-frame ConsoleLogger (very noisy).
 */
export function loadConfig(env = process.env) {
  const cfg = {
    email: env.EUFY_EMAIL,
    password: env.EUFY_PASSWORD,
    country: env.EUFY_COUNTRY || "GB",
    host: env.BRIDGE_HOST || "0.0.0.0",
    port: Number(env.BRIDGE_PORT || 3000),
    session: env.EUFY_SESSION || "./data/.eufy-session.json",
    // Device identity this bridge presents to eufy. Unset → the SDK derives a stable one from the account
    // email, which is right for a single bridge. Two bridges on one account need a unique value each, or
    // they displace each other's session and split push delivery.
    openudid: env.BRIDGE_OPENUDID || undefined,
    go2rtcConfig: env.GO2RTC_CONFIG || "./go2rtc.yaml",
    // go2rtc's own REST API port — written into the generated go2rtc.yaml (see go2rtc-config.mjs)
    // AND used by go2rtc-recover.mjs to reset a stream stuck by go2rtc's own exec-producer race
    // (AlexxIT/go2rtc#163 / #1204). Both must stay in sync, hence one shared cfg field.
    go2rtcApiPort: Number(env.GO2RTC_API_PORT || 1984),
    selfHost: env.BRIDGE_SELF_HOST || "127.0.0.1",
    // Cloud poll interval (ms). Unset → the SDK default (600000 = 10 min). Changeable live via the
    // config.set WS command. 0 disables polling.
    pollMs: env.EUFY_POLL_MS ? Number(env.EUFY_POLL_MS) : undefined,
    // Auto-off a live stream after this many ms with no detection event. A battery camera bleeds power
    // while its P2P live session is up, and go2rtc holds /stream open as long as anything consumes it —
    // so keep the feed only while detections are recent. Default 5 min; 0 disables.
    streamIdleMs: env.STREAM_IDLE_MS != null ? Number(env.STREAM_IDLE_MS) : 300_000,
    // Battery-saver: a BATTERY camera left with the device's native `rtspStream` publish ON encodes
    // continuously and drains, even when nobody consumes it. If a battery device has rtspStream=true and
    // has been idle this long, turn rtspStream OFF on the device. Default 5 min; 0 disables.
    rtspIdleOffMs: env.RTSP_IDLE_OFF_MS != null ? Number(env.RTSP_IDLE_OFF_MS) : 300_000,
    // Battery-saver: go2rtc keeps retrying a camera that can't connect, and every retry wakes its radio.
    // After a SECOND consecutive failed open, answer 503 for this long without touching the camera,
    // doubling per further failure up to STREAM_FAIL_BACKOFF_MAX_MS. The first failure is free: one failed
    // cold start is routine on a battery camera and HA's own retry usually succeeds. Cleared by the first
    // video byte or a detection. Default 30s; 0 disables.
    streamFailBackoffMs: env.STREAM_FAIL_BACKOFF_MS != null ? Number(env.STREAM_FAIL_BACKOFF_MS) : 30_000,
    // Instant live view (see instant-picture.mjs): show a camera's last picture, dimmed, until its live
    // video arrives, instead of leaving the viewer to time out while a battery camera wakes. On by default;
    // STREAM_INSTANT=0 turns it off everywhere, STREAM_INSTANT_OFF_DEVICES for the listed serials only.
    streamInstant: env.STREAM_INSTANT == null || env.STREAM_INSTANT === "" ? true : truthy(env.STREAM_INSTANT),
    streamInstantOffDevices: snList(env.STREAM_INSTANT_OFF_DEVICES),
    // The longest a held picture may stay up before the connection is dropped: a camera that never wakes
    // must end in an error, not an old picture that never changes. Default 45s; 0 removes the limit.
    streamInstantMaxMs: env.STREAM_INSTANT_MAX_MS ? Number(env.STREAM_INSTANT_MAX_MS) : 45_000,
    // Event pre-warm: the SDK can speculatively open a camera's P2P session on a high-intent event
    // (doorbell/person/pet/package) so a following live view starts instantly. OFF by default here — it
    // holds a battery camera's radio open for ~28s per event. Set BRIDGE_PREWARM=1 to enable the SDK's
    // default pre-warm events.
    prewarm: truthy(env.BRIDGE_PREWARM),
    // Declared frame rate go2rtc's ffmpeg pull uses to derive real timestamps for a camera's raw,
    // untimed Annex-B feed (see go2rtc-config.mjs) — the P2P wire carries no fps of its own. 15 matches
    // what real Eufy cameras were consistently measured at; override only if a specific model is
    // confirmed to run at a different real rate (a wrong guess here shows up as visibly wrong playback
    // speed, not a silent failure).
    streamFps: env.BRIDGE_STREAM_FPS ? Number(env.BRIDGE_STREAM_FPS) : 15,
    // go2rtc's own ffmpeg-subprocess log level (see go2rtc-config.mjs) — "error" (go2rtc's own default)
    // is normal-operation quiet; set GO2RTC_FFMPEG_LOG=debug to diagnose a stream that won't play.
    go2rtcFfmpegLog: env.GO2RTC_FFMPEG_LOG || "error",
    // go2rtc's GLOBAL log level — the fallback every internal module without its own override uses,
    // including the "exec" module that actually spawns ffmpeg and decides whether to forward its stderr
    // into the visible log at all. Unset by default (go2rtc keeps its own built-in "info" default);
    // GO2RTC_FFMPEG_LOG alone is NOT enough to see ffmpeg's output — set this to "debug" too.
    go2rtcLogLevel: env.GO2RTC_LOG_LEVEL || undefined,
    // How long a /stream feed is kept open after its consumer disconnects, before actually tearing it
    // down. Exists because Home Assistant's own RTSP client hard-codes a 5s read timeout with no
    // override hook — a camera whose P2P handshake takes longer than that (confirmed ~10-11s on real
    // hardware) always fails HA's FIRST attempt. HA auto-retries ~10s later; keeping the P2P session
    // warm across that gap means the retry reuses an already-flowing feed instead of paying a fresh
    // handshake, so it succeeds well inside the 5s window on the SECOND try. 30s comfortably covers the
    // observed ~15s worst-case gap between HA's first failure and its retry. 0 disables (restores the
    // previous tear-down-immediately behaviour).
    streamReconnectGraceMs: env.STREAM_RECONNECT_GRACE_MS != null ? Number(env.STREAM_RECONNECT_GRACE_MS) : 30_000,
    // Periodic snapshot warm-up for /snapshot/<sn> (see snapshot-warmup.mjs) — how often the FULL
    // staggered sweep across every camera re-runs. Minutes, not ms: a human picks this as "every 30
    // minutes", not a raw millisecond count. 0/unset disables the feature entirely — /snapshot keeps
    // today's behaviour (a live P2P pull on every request, no caching).
    snapshotWarmMs: env.SNAPSHOT_WARM_INTERVAL_MIN ? Number(env.SNAPSHOT_WARM_INTERVAL_MIN) * 60_000 : 0,
    // Gap between each camera's turn within one sweep, so it doesn't hit every station's shared P2P
    // slot at once — the same reason the old eufy_security_guard integration staggered its own
    // equivalent loop. Default 5s.
    snapshotWarmStaggerMs: env.SNAPSHOT_WARM_STAGGER_MS != null ? Number(env.SNAPSHOT_WARM_STAGGER_MS) : 5000,
    // Optional allowlist (comma-separated serials) — unset warms every camera the bridge knows about.
    snapshotWarmDevices: snList(env.SNAPSHOT_WARM_DEVICES),
    // Devices that must NEVER pay for a live P2P pull for a snapshot, full stop — not on the periodic
    // sweep above, and not as this camera's own /snapshot fallback either. `/snapshot` for one of these
    // only ever serves whatever's already sitting around: the warm-up cache, Eufy's own retained
    // picture, or (last resort) this bridge's own persisted "Last event" cover — never a fresh capture.
    // Independent of snapshotWarmDevices: works whether or not the periodic sweep is even enabled.
    snapshotNoLiveDevices: snList(env.SNAPSHOT_NO_LIVE_DEVICES),
    // How many CONSECUTIVE failed live-pull attempts (not the piggyback/no-live/already-streaming
    // skips — see snapshot-warmup.mjs) before broadcasting snapshotWarmupDegraded, so a real user can
    // build an HA automation/notification on it instead of only finding out by reading bridge logs.
    // 3 (~1.5h at the default 30-min sweep) — long enough that one ordinary transient blip (confirmed
    // to happen on its own, self-recovering, harmless) never fires it, short of the many-hours-long
    // sustained failure that actually burns real battery.
    snapshotWarmupAlertThreshold: Number(env.SNAPSHOT_WARMUP_ALERT_THRESHOLD || 3),
    // EXPERIMENTAL, per-device opt-in trial (see go2rtc-config.mjs for the full reasoning): swap a
    // camera's go2rtc source from this project's default `video=h264` full transcode to a cheap
    // `video=copy#async` stream-copy + wall-clock re-stamp instead — the fix the community
    // mega-yfue/ha-eufy-sdk-bridge fork found (PR #64) for the same untimed-raw-feed problem, using a
    // go2rtc-native flag (`internal/ffmpeg/ffmpeg.go`: `-use_wallclock_as_timestamps 1 -async 1`), not a
    // fork of go2rtc itself. Unset by default — nothing changes for a camera not named here.
    go2rtcCopyAsyncDevices: snList(env.GO2RTC_COPY_ASYNC_DEVICES),
  };

  cfg.pushSession = path.join(path.dirname(cfg.session), ".eufy-fcm.json"); // beside the session file

  const DEBUG = truthy(env.BRIDGE_DEBUG);
  const DEBUG_P2P = truthy(env.BRIDGE_DEBUG_P2P);
  const dbg = (...a) => {
    if (DEBUG) console.log("[bridge:dbg]", ...a);
  };

  // Event log — a NARROW, always-on-by-default trace of just the realtime-event path: a push/semantic
  // event arriving, how many frontend (WS) clients it was broadcast to, and each "Last event" image
  // fetch. This is NOT the BRIDGE_DEBUG firehose — it fires only on real events, so it's quiet on an idle
  // system and is what a "why isn't Last event updating" report needs. Set BRIDGE_EVENT_LOG=0 to silence.
  const EVENT_LOG = env.BRIDGE_EVENT_LOG == null ? true : truthy(env.BRIDGE_EVENT_LOG);
  const eventLog = (...a) => {
    if (EVENT_LOG) console.log("[bridge:event]", ...a);
  };

  return {
    cfg,
    SCHEMA_VERSION,
    DEBUG,
    DEBUG_P2P,
    dbg,
    EVENT_LOG,
    eventLog,
    eventImageDir: path.dirname(cfg.session), // last-event thumbnails live beside the session file
    FORWARDED_EVENTS,
    DETECTION_EVENTS,
    PUSH_STALL_MS,
    SUSPEND_RELEASE_MS,
    STREAM_FAIL_BACKOFF_MAX_MS,
  };
}
