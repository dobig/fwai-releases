/**
 * The China edge: relay and T3 Connect hosts reach Cloudflare through a CN2 GIA VPS in San José.
 * The VPS is found by name, so moving it is a DNS change. Its nginx whitelist must match
 * `TUNNEL_HOST` (`deploy/cn-edge/nginx/{stream,http}.conf`).
 */
export const CN_EDGE_HOST = "edge.cn.fwaii.com";

/** cloudflared opens one HA connection per distinct `--edge` name, and needs names, not IPs. */
export const CN_EDGE_TUNNEL_EDGES = [1, 2, 3, 4].map((index) => `edge-${index}.cn.fwaii.com:7844`);

/** How long an edge attempt may take to connect before the direct route takes over. */
export const CN_EDGE_CONNECT_TIMEOUT_MS = 5_000;

/** After an edge failure, plain requests go direct this long; WebSocket attempts still try it. */
export const CN_EDGE_RETRY_AFTER_MS = 60_000;

/**
 * The fixed `*.fwaii-tunnel.com` labels the edge carries, besides T3 Connect's `(prod|staging)-<16hex>`:
 * the relay and the cloud environment provisioning API (FWAI_CLOUD_URL). A new tunnel host (the
 * cloud controller's, if it ever gets its own name) goes here and in both whitelists of
 * `deploy/cn-edge/nginx/{stream,http}.conf`, on the box first.
 */
const CN_EDGE_TUNNEL_LABELS = ["relay", "relay-staging", "cloud", "cloud-staging"] as const;

const TUNNEL_HOST = new RegExp(
  `^(${CN_EDGE_TUNNEL_LABELS.join("|")}|(?:prod|staging)-[0-9a-f]{16})\\.fwaii-tunnel\\.com$`,
  "u",
);

/** `T3CODE_FWAI_CN_EDGE=off` sends everything direct. */
export const cnEdgeEnabled = (value: string | null | undefined): boolean =>
  value?.trim().toLowerCase() !== "off";

/** The edge's L7 name for a whitelisted tunnel host, or `null` for every other host. */
export const cnEdgeHostname = (hostname: string): string | null => {
  const label = TUNNEL_HOST.exec(hostname.toLowerCase())?.[1];
  return label === undefined ? null : `${label}.cn.fwaii.com`;
};

// String surgery, not `URL`: React Native's `URL` cannot set a hostname.
const SECURE_URL = /^(https|wss):\/\/([^/?#@:]+)(?::443)?([/?#].*)?$/iu;

/** The same URL on the edge's L7 name, for `https:`/`wss:` URLs to a whitelisted host. */
export const cnEdgeUrl = (url: string): string | null => {
  const match = SECURE_URL.exec(url);
  if (match === null) return null;
  const hostname = cnEdgeHostname(match[2]!);
  if (hostname === null) return null;
  return `${match[1]!.toLowerCase()}://${hostname}${match[3] ?? "/"}`;
};

/**
 * When the edge last worked or failed. An edge failure is logged once, then the edge is skipped
 * for plain requests until `CN_EDGE_RETRY_AFTER_MS` passes or an edge connection works again.
 */
export class CnEdgeHealth {
  #upUntil = 0;
  #downUntil = 0;
  readonly #now: () => number;
  readonly #log: (cause: unknown) => void;

  constructor(options: { readonly now?: () => number; readonly log: (cause: unknown) => void }) {
    this.#now = options.now ?? Date.now;
    this.#log = options.log;
  }

  /** `edge`: worked recently; `unknown`: try it and confirm; `direct`: failed recently. */
  get state(): "edge" | "unknown" | "direct" {
    const now = this.#now();
    if (now < this.#downUntil) return "direct";
    return now < this.#upUntil ? "edge" : "unknown";
  }

  succeeded(): void {
    this.#upUntil = this.#now() + CN_EDGE_RETRY_AFTER_MS;
    this.#downUntil = 0;
  }

  failed(cause: unknown): void {
    const now = this.#now();
    if (now >= this.#downUntil) this.#log(cause);
    this.#downUntil = now + CN_EDGE_RETRY_AFTER_MS;
    this.#upUntil = 0;
  }
}
