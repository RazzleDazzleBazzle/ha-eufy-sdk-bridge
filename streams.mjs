// Session-per-streaming-camera.
//
// The SDK keeps ONE P2P session per station, and the HomeBase tags every inbound media frame channel 0
// regardless of which camera was started — so two cameras streamed through one session arrive
// byte-identical (measured: two handles got the same frames, bitrate doubled). A separate EufyMega
// instance per streaming camera means a separate session, which keeps them apart. Measured working:
// five cameras concurrently, every pair byte-distinct, ~4.4 Mbps aggregate.
//
// These clients share the session FILE, so they hydrate the same token instead of logging in again —
// eufy permits one active login per account, and a second login kicks the first.
//
// This is a workaround at the wrong layer; the right fix is session-per-stream INSIDE the SDK, after
// which this whole file collapses to reusing the one control client.
import { EufyMega, FileSessionStore, LoginStatus } from "@razzledazzlebazzle/eufy-sdk";

const clients = new Map(); // sn -> EufyMega

/**
 * Options for a stream-only client. Exported so the realtime opt-out is testable without a login.
 *
 * `autoRealtime: false` matters most. login() otherwise starts this client's OWN realtime channels,
 * including a second FCM push client on the same account. eufy delivers push to one registration, so the
 * newest login takes delivery and the CONTROL client stops receiving events — with no error, and with
 * /healthz still reporting pushConnected. Upstream measured one /stream open silencing motion/person
 * events account-wide until a restart (mega-yfue a49b773). These clients only carry a P2P media session,
 * which openReadable() opens on demand, so they need no realtime of their own.
 */
export function streamClientOptions(cfg) {
  return {
    email: cfg.email,
    password: cfg.password,
    countryCode: cfg.country,
    store: new FileSessionStore(cfg.session), // shared session file → hydrate, no fresh login
    openudid: cfg.openudid, // same identity as the control client (matches the shared session)
    autoRealtime: false, // NEVER start a second push channel — see above
  };
}

/** Get (or lazily create + hydrate) the dedicated stream client for a camera. */
export async function streamClientFor(sn, cfg) {
  let client = clients.get(sn);
  if (client) return client;
  client = new EufyMega(streamClientOptions(cfg));
  client.on("error", (e) => console.error(`[bridge] stream(${sn}) sdk error: ${e?.message ?? e}`));
  const result = await client.login();
  if (result.status !== LoginStatus.Ok) {
    clients.delete(sn);
    throw new Error(`stream client for ${sn} could not hydrate session (${result.status})`);
  }
  clients.set(sn, client);
  return client;
}

/**
 * Forget a camera's stream client after a failed open, so the next attempt builds a fresh session instead
 * of reusing one whose P2P session may be dead. The cache never expires on its own.
 */
export function dropStreamClient(sn) {
  const client = clients.get(sn);
  if (!client) return;
  clients.delete(sn);
  void client.disconnect?.()?.catch?.(() => {});
}

/** Tear down every stream client (on shutdown). */
export async function closeStreamClients() {
  await Promise.all([...clients.values()].map((c) => c.disconnect?.().catch(() => {})));
  clients.clear();
}
