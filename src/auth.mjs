// Auth + session lifecycle, driven over the WS. If eufy demands 2FA/captcha the bridge does NOT exit —
// it surfaces the need and lets the frontend answer. A cloud token kicked/expired AFTER boot is treated
// as a first-class state (`reauth`) so HA stops trusting stale poll data, and re-login is attempted in
// place. Reads cross-module functions (broadcast, completeBoot) off `ctx` at call time.
import { LoginStatus } from "@razzledazzlebazzle/eufy-sdk";

export function createAuth(ctx) {
  const { eufy } = ctx;
  const { flags } = ctx.state;

  /** The normalized auth state a frontend reads — one shape for auth.status, the `auth` event and /healthz. */
  function authStatus() {
    // A post-boot session loss outranks `ready`: surface the re-auth need so HA stops trusting stale state.
    if (flags.sessionLost) {
      if (flags.lastLogin?.status === LoginStatus.Captcha) {
        return { state: "require_captcha", image: flags.lastLogin.image, retry: flags.lastLogin.retry };
      }
      if (flags.lastLogin?.status === LoginStatus.TwoFactor) {
        return { state: "require_2fa", method: flags.lastLogin.method };
      }
      return { state: "reauth" }; // kicked; automatic re-login in progress or just failed
    }
    if (flags.ready) return { state: "ok" };
    if (flags.lastLogin?.status === LoginStatus.Captcha) {
      return { state: "require_captcha", image: flags.lastLogin.image, retry: flags.lastLogin.retry };
    }
    if (flags.lastLogin?.status === LoginStatus.TwoFactor) {
      return { state: "require_2fa", method: flags.lastLogin.method };
    }
    return { state: "pending" };
  }

  /** Apply a LoginResult: complete the boot on success, and always tell every client the new auth state. */
  async function applyLogin(result) {
    flags.lastLogin = result;
    if (result.status === LoginStatus.Ok) {
      await ctx.completeBoot(); // no-op once `ready` (first boot only), so re-auth never re-wires listeners
      if (flags.sessionLost) {
        // Recovered from a post-boot expiry: clear the flag and re-arm the poll under the fresh epoch.
        flags.sessionLost = false;
        eufy.setPollInterval(eufy.pollIntervalMs);
        flags.lastActivity = Date.now();
        flags.pushSince = Date.now();
      }
    }
    ctx.broadcast({ event: "auth", ...authStatus() });
  }

  /** Guarded entry: kick off a single re-auth after a post-boot session loss. `err` is the SDK's error. */
  function maybeRecoverSession(err) {
    if (flags.ready && !flags.sessionLost && !flags.recovering) void onSessionExpired(err);
  }

  /** The SDK reports an expiry it met in the background on `sessionExpired` ONLY, never on `error`. */
  function listenForSessionExpiry() {
    eufy.on("sessionExpired", (err) => maybeRecoverSession(err));
  }

  /**
   * The cloud token was kicked/invalidated after boot. Surface the loss to HA at once (so it stops
   * trusting stale poll data), then try to re-login in place. A fresh login usually needs 2FA — that is
   * broadcast as `require_2fa`, so HA can drive the re-auth immediately rather than after the 30-min
   * poll-stall watchdog exits the process.
   */
  async function onSessionExpired(err) {
    flags.sessionLost = true;
    flags.recovering = true; // also blocks the poll-stall watchdog from racing this
    ctx.broadcast({ event: "auth", ...authStatus() });
    // A login before the SDK's hold-off ends extends it, so wait it out first (0 when it states none).
    const wait = Math.max(0, Number(err?.retryAfterMs) || 0);
    console.error(
      `[bridge] cloud session expired (kicked/invalid) — re-authenticating${wait ? ` in ${Math.ceil(wait / 1000)}s` : ""}`,
    );
    try {
      if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
      if (!flags.sessionLost) return; // someone completed a login over the WS while we waited
      await eufy.disconnect().catch(() => {});
      await applyLogin(await eufy.login()); // Ok → clears sessionLost + re-arms; else → surfaces require_2fa
      if (flags.sessionLost)
        console.error(`[bridge] re-login needs user action (${flags.lastLogin?.status}) — drive auth.submit`);
      else console.log("[bridge] cloud session re-established after expiry");
    } catch (err) {
      ctx.broadcast({ event: "auth", ...authStatus() });
      console.error(`[bridge] session recovery failed: ${err?.message ?? err}`);
    } finally {
      flags.recovering = false;
    }
  }

  return { authStatus, applyLogin, maybeRecoverSession, onSessionExpired, listenForSessionExpiry };
}
