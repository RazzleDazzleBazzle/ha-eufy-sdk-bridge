// Periodic snapshot warm-up for the "current still" endpoint (/snapshot/<sn>) — a DIFFERENT concern
// from warmup.mjs's event-driven "Last event" thumbnail, though it deliberately piggybacks on it below.
//
// Right now /snapshot/<sn> pays for a live P2P wake on EVERY request, with no throttling at all —
// fine for an occasional manual check, but Apple Home (and anything else polling a camera tile) decides
// entirely on its own when to ask, on a cadence this bridge has no influence over. A burst of those
// requests today means a burst of live wakes. This sweeps every camera on its own schedule instead and
// caches the result, so a request costs at most one wake per `snapshotWarmMs`, however many callers ask
// in between — the same reason the old eufy_security_guard integration had its own interval+stagger
// snapshot loop, just moved here so every /snapshot consumer (HomeKit, the HA dashboard, anything else)
// benefits uniformly instead of one integration's camera platform doing it alone.
import fs from "node:fs/promises";
import path from "node:path";

export function createSnapshotWarmup(ctx) {
  const { cfg, eufy, eventImageDir } = ctx;
  const { snapshotCache, activeStreams } = ctx.state;
  // Shared with a direct/forced /snapshot request (see http-routes.mjs) — a real, usage-driven live-
  // pull failure counts toward the SAME streak this sweep's own attempts do. See live-pull-health.mjs.
  const { recordLiveAttempt } = ctx;

  let sweeping = false; // re-entrancy guard: a slow sweep must not overlap the next interval tick

  /**
   * Adopt warmup.mjs's persisted last-event-<sn>.jpg if it's newer than our own last capture.
   *
   * A real detection already produced that picture for free (no P2P cost at all — it rides the push
   * channel), so paying for a live pull just to get another one is wasted battery on a battery camera.
   * File mtime is the freshness signal: the SDK's own `snapshotStored()` returns bytes with no
   * timestamp, but warmup.mjs's `persistIfChanged` overwrites this exact file every time a genuinely
   * newer event image lands, so its mtime already says what we need without any SDK changes.
   */
  async function adoptEventImageIfFresher(sn) {
    const file = path.join(eventImageDir, `last-event-${sn}.jpg`);
    try {
      const stat = await fs.stat(file);
      const cached = snapshotCache.get(sn);
      if (cached && cached.capturedAt >= stat.mtimeMs) return false;
      const jpeg = await fs.readFile(file);
      snapshotCache.set(sn, { jpeg, capturedAt: stat.mtimeMs });
      return true;
    } catch {
      return false; // no event-image file yet for this device
    }
  }

  /** Refresh one camera's cached snapshot — piggyback first, a live P2P pull only if that didn't land. */
  async function warmOne(sn) {
    if (await adoptEventImageIfFresher(sn)) return;
    // This device must never pay for a live pull, full stop — the piggyback above is the only source
    // its cache ever gets from this sweep. See snapshotNoLiveDevices in config.mjs.
    if (cfg.snapshotNoLiveDevices?.has(sn)) return;
    // Someone's actively watching this camera right now (our own /stream) — a warm-up pull would
    // contend for the same station's P2P slot for no reason; the live viewer already keeps things fresh.
    if (activeStreams.has(sn)) return;
    try {
      const cam = (await eufy.getDevice(sn)).camera?.();
      if (!cam?.snapshotLive) return;
      // Time and log every pull, not just failures: a live pull can light a camera's spotlight in the
      // dark, and without a success line the log can't say whether one ran when a light misbehaved.
      const startedAt = Date.now();
      const { jpeg, retained } = await cam.snapshotLive();
      ctx.eventLog?.(
        `snapshot warm-up: ${sn} live pull ${retained ? "retained" : "ok"} (${Date.now() - startedAt}ms, ${jpeg?.length ?? 0}B)`,
      );
      if (jpeg?.length) {
        // A `retained` result is the SDK's OWN stale fallback, not a genuine live capture (confirmed on
        // real hardware, 2026-09-28: a "successful" retained result served a two-week-old frame).
        // Caching it here would stamp that stale image with a FRESH capturedAt, hiding real staleness
        // from anyone reading this cache — leave whatever's already there alone instead, and count this
        // the same way a thrown failure counts, so a camera quietly stuck on retained forever still
        // crosses the alert threshold (nothing ever throws, so it otherwise never would).
        if (!retained) snapshotCache.set(sn, { jpeg, capturedAt: Date.now() });
        recordLiveAttempt(sn, !retained, retained ? "retained (SDK fallback, not a genuine live capture)" : undefined);
      }
    } catch (e) {
      ctx.eventLog?.(`snapshot warm-up: ${sn} failed (${e?.message ?? e})`);
      recordLiveAttempt(sn, false, e);
    }
  }

  /**
   * One full staggered sweep across every (optionally allow-listed) camera.
   *
   * Reads the camera roster from `ctx.state.cameraTargets` — populated as a side effect of the last
   * full deviceList() ANY caller made (boot, or an HA `devices.list` poll) — rather than calling
   * deviceList() itself. deviceList() pays for one Eufy-cloud HTTP round-trip per device; doing that
   * again here on every sweep tick meant this sweep and HA's own poll could both be mid-fan-out at
   * once, doubling concurrent cloud load right when a coincidental overlap landed. Which devices ARE
   * cameras essentially never changes, so riding whatever the last real fetch already learned is fine.
   */
  async function snapshotWarmupTick() {
    if (!cfg.snapshotWarmMs || sweeping) return;
    sweeping = true;
    try {
      const targets = ctx.state.cameraTargets.filter(
        (sn) => !cfg.snapshotWarmDevices || cfg.snapshotWarmDevices.has(sn),
      );
      for (const sn of targets) {
        await warmOne(sn);
        if (cfg.snapshotWarmStaggerMs) await new Promise((r) => setTimeout(r, cfg.snapshotWarmStaggerMs));
      }
    } finally {
      sweeping = false;
    }
  }

  return { snapshotWarmupTick, adoptEventImageIfFresher };
}
