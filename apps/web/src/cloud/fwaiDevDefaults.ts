// The dev runner's stack for this bundle (scripts/lib/fwai-dev-endpoints.ts); empty outside it.
const devStack = import.meta.env.VITE_T3CODE_FWAI_DEV_STACK as string | undefined;
let runningCustomFrontend: boolean | undefined;

/**
 * `--stage none` (or a fixture) drops the gateway and relay, whatever `.env` says. A stack nobody
 * chose is dropped too when the bundle runs as an installed desktop app's custom frontend, which
 * then keeps the public configuration it would have had with nothing set.
 */
export function fwaiDevDefault(value: string | undefined): string | undefined {
  if (devStack === "none") return undefined;
  if (devStack !== "default" || typeof window === "undefined") return value;
  // Switching frontends reloads the window, so one synchronous IPC read per load is enough.
  runningCustomFrontend ??= window.desktopBridge?.isCustomFrontend?.() === true;
  return runningCustomFrontend ? undefined : value;
}

/**
 * A dev launch with a stack signs in from the browser on loopback too: both gateways answer CORS
 * for http://127.0.0.1:<port> and http://localhost:<port>. Release builds carry no stack.
 */
export function isFwaiDevLoopbackOrigin(location: Pick<Location, "hostname">): boolean {
  if (devStack !== "default" && devStack !== "chosen") return false;
  return location.hostname === "127.0.0.1" || location.hostname === "localhost";
}
