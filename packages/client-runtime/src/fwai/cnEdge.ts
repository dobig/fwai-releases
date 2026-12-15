// oxlint-disable effecttsgo/global-timers, effecttsgo/global-console -- Wraps the platform's fetch and WebSocket below any Effect runtime.
// Relay and T3 Connect traffic goes through the China edge and falls back to the direct route
// when the edge fails. Everything above fetch/WebSocket (DPoP `htu`, same-origin
// checks, stored URLs) keeps the original `*.fwaii-tunnel.com` URL; only the request moves.
import {
  CN_EDGE_CONNECT_TIMEOUT_MS,
  CN_EDGE_HOST,
  CnEdgeHealth,
  cnEdgeUrl,
} from "@t3tools/shared/fwaiCnEdge";
import type * as Socket from "effect/socket/Socket";

export interface CnEdgeRoute {
  readonly health: CnEdgeHealth;
  /** The edge URL for `url`, or `null` to send it as it is. */
  readonly edgeUrl: (url: string) => string | null;
  /**
   * Whether the edge answers at all; concurrent callers share one probe. Only a failure is
   * recorded: a reachable box says nothing about whether it can reach Cloudflare.
   */
  readonly probe: () => Promise<boolean>;
}

const originOf = (url: string) =>
  /^(?:https|wss):\/\/[^/?#]+/iu.exec(url)?.[0].replace(/^wss:/iu, "https:").toLowerCase();

export function makeCnEdgeRoute(options: {
  /** The platform's own fetch, for the probe. */
  readonly fetch: typeof globalThis.fetch;
  /** A page loaded from a tunnel host keeps its own same-origin requests. */
  readonly pageOrigin?: string | undefined;
  readonly now?: () => number;
  readonly log?: (cause: unknown) => void;
}): CnEdgeRoute {
  const health = new CnEdgeHealth({
    ...(options.now ? { now: options.now } : {}),
    log:
      options.log ??
      ((cause) =>
        console.warn(
          "China edge unreachable; using the direct route:",
          cause instanceof Error ? cause.message : ((cause as { type?: string })?.type ?? cause),
        )),
  });
  // Called unbound: browsers refuse `fetch` with any `this` but the global.
  const platformFetch = options.fetch;
  const pageOrigin = options.pageOrigin?.toLowerCase();
  let probing: Promise<boolean> | null = null;
  const probe = async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CN_EDGE_CONNECT_TIMEOUT_MS);
    try {
      // Any answer proves the box is reachable; `no-cors` keeps browsers from needing CORS for it.
      await platformFetch(`https://${CN_EDGE_HOST}/health`, {
        mode: "no-cors",
        cache: "no-store",
        credentials: "omit",
        signal: controller.signal,
      });
      return true;
    } catch (cause) {
      health.failed(cause);
      return false;
    } finally {
      clearTimeout(timer);
      probing = null;
    }
  };
  return {
    health,
    edgeUrl: (url) =>
      pageOrigin !== undefined && originOf(url) === pageOrigin ? null : cnEdgeUrl(url),
    probe: () => (probing ??= probe()),
  };
}

const isStream = (body: unknown) =>
  typeof ReadableStream !== "undefined" && body instanceof ReadableStream;

// The edge's nginx answers these itself when it cannot reach Cloudflare or is rate limiting.
// Everything Cloudflare answers carries `cf-ray` (nginx rewrites `Server`, so that tells nothing).
// Browsers hide `cf-ray` from cross-origin reads, but there nginx's own answers lack CORS headers
// and already fail the fetch, so only non-CORS responses are judged here.
const isEdgeRefusal = (response: Response) =>
  response.type !== "cors" &&
  [429, 502, 503, 504].includes(response.status) &&
  !response.headers.has("cf-ray");

const IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "OPTIONS", "PUT", "DELETE"]);

/**
 * Whitelisted requests go through the edge. An unconfirmed edge, or a request without headers after
 * a few seconds, asks the probe; an unreachable edge abandons the request. A failed request is sent
 * again directly only if that cannot run it twice: idempotent, nginx's 429, or edge unreachable.
 */
export function makeCnEdgeFetch(
  base: typeof globalThis.fetch,
  route: CnEdgeRoute,
): typeof globalThis.fetch {
  return (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : null;
    const edgeUrl = url === null ? null : route.edgeUrl(url);
    const state = route.health.state;
    if (edgeUrl === null || state === "direct") return base(input, init);
    const stream = isStream(init?.body);
    if (stream && state !== "edge") return base(input, init);
    return fetchViaEdge({
      base,
      route,
      edgeUrl,
      input,
      init,
      stream,
      probeAfterMs: state === "edge" ? CN_EDGE_CONNECT_TIMEOUT_MS : 0,
    });
  };
}

async function fetchViaEdge(options: {
  readonly base: typeof globalThis.fetch;
  readonly route: CnEdgeRoute;
  readonly edgeUrl: string;
  readonly input: Parameters<typeof globalThis.fetch>[0];
  readonly init: RequestInit | undefined;
  readonly stream: boolean;
  readonly probeAfterMs: number;
}): Promise<Response> {
  const { base, route, init } = options;
  const callerSignal = init?.signal ?? undefined;
  const controller = new AbortController();
  // Stays attached for the response's lifetime so the caller can still abort its body.
  const forwardAbort = () => controller.abort(callerSignal?.reason);
  if (callerSignal?.aborted) forwardAbort();
  else callerSignal?.addEventListener("abort", forwardAbort, { once: true });
  let answered = false;
  let unreachable = false;
  const checkEdge = () =>
    void route.probe().then((reachable) => {
      if (reachable || answered) return;
      unreachable = true;
      controller.abort();
    });
  const timer =
    options.probeAfterMs === 0 ? checkEdge() : setTimeout(checkEdge, options.probeAfterMs);
  const idempotent = IDEMPOTENT_METHODS.has((init?.method ?? "GET").toUpperCase());
  try {
    const response = await base(options.edgeUrl, { ...init, signal: controller.signal });
    answered = true;
    clearTimeout(timer);
    if (!isEdgeRefusal(response)) {
      route.health.succeeded();
      return response;
    }
    route.health.failed(new Error(`China edge answered ${response.status}`));
    // nginx's 502/503/504 can come after the origin has read the request.
    if (options.stream || !(idempotent || response.status === 429)) return response;
    await response.body?.cancel().catch(() => undefined);
  } catch (cause) {
    answered = true;
    clearTimeout(timer);
    if (callerSignal?.aborted) throw cause;
    route.health.failed(cause);
    if (options.stream) throw cause;
    if (!idempotent && !unreachable && (await route.probe())) throw cause;
  }
  callerSignal?.removeEventListener("abort", forwardAbort);
  return base(options.input, init);
}

type EventType = "open" | "message" | "error" | "close";
type Handler = (event: Socket.WebSocketEvent) => void;
type Opener = (url: string) => Socket.WebSocketLike;

const EVENT_TYPES: ReadonlyArray<EventType> = ["open", "message", "error", "close"];

let directOpens = 0;

/** Opens a socket that a CN edge wrapper further down must leave on the direct route. */
function openDirect(open: Opener, url: string): Socket.WebSocketLike {
  directOpens += 1;
  try {
    return open(url);
  } finally {
    directOpens -= 1;
  }
}

/**
 * Every connect tries the edge first; an edge failure continues on a direct socket at once. A slow
 * edge is raced, not abandoned, by a direct socket after a few seconds: its upgrade may already
 * have spent the URL's single-use DPoP proof. The caller sees an error only if both fail.
 */
export class CnEdgeWebSocket implements Socket.WebSocketLike {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  readonly url: string;
  onopen: Handler | null = null;
  onmessage: Handler | null = null;
  onerror: Handler | null = null;
  onclose: Handler | null = null;

  /** The socket the caller is on once settled; while connecting, the latest candidate. */
  #socket: Socket.WebSocketLike;
  /** The sockets still trying to open; `null` once one opened, all failed, or the caller closed. */
  #pending: Set<Socket.WebSocketLike> | null = null;
  #edge: Socket.WebSocketLike | null = null;
  #openDirect: (() => Socket.WebSocketLike) | null;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #binaryType: string | undefined;
  readonly #health: CnEdgeHealth;
  readonly #listeners = new Map<EventType, Array<{ listener: Handler; once: boolean }>>();

  constructor(url: string, edgeUrl: string, open: Opener, health: CnEdgeHealth) {
    this.url = url;
    this.#health = health;
    this.#openDirect = () => openDirect(open, url);
    let edge: Socket.WebSocketLike;
    try {
      edge = open(edgeUrl);
    } catch (cause) {
      this.#openDirect = null;
      health.failed(cause);
      this.#socket = this.#attach(openDirect(open, url));
      return;
    }
    this.#edge = edge;
    this.#socket = this.#attach(edge);
    this.#pending = new Set([edge]);
    this.#timer = setTimeout(() => this.#startDirect(), CN_EDGE_CONNECT_TIMEOUT_MS);
  }

  get readyState(): number {
    return this.#pending === null ? this.#socket.readyState : CnEdgeWebSocket.CONNECTING;
  }

  get binaryType(): string {
    return this.#binaryType ?? this.#underlying("binaryType") ?? "blob";
  }

  set binaryType(value: string) {
    this.#binaryType = value;
    for (const socket of this.#pending ?? [this.#socket]) this.#applyBinaryType(socket);
  }

  get protocol(): string {
    return this.#underlying("protocol") ?? "";
  }

  get extensions(): string {
    return this.#underlying("extensions") ?? "";
  }

  get bufferedAmount(): number {
    return this.#underlying("bufferedAmount") ?? 0;
  }

  send(data: string | Uint8Array<ArrayBuffer>): void {
    if (this.#pending !== null) {
      throw new Error("InvalidStateError: WebSocket is still connecting");
    }
    this.#socket.send(data);
  }

  close(code?: number, reason?: string): void {
    const pending = this.#pending;
    if (pending !== null) {
      // The caller sees the close of one socket; the others are dropped unheard.
      this.#settle();
      for (const other of pending) if (other !== this.#socket) closeQuietly(other);
    }
    this.#socket.close(code, reason);
  }

  addEventListener(
    type: EventType,
    listener: Handler,
    options?: boolean | { readonly once?: boolean },
  ): void {
    const entries = this.#listeners.get(type) ?? [];
    if (entries.some((entry) => entry.listener === listener)) return;
    entries.push({ listener, once: typeof options === "object" && options.once === true });
    this.#listeners.set(type, entries);
  }

  removeEventListener(type: EventType, listener: Handler): void {
    const entries = this.#listeners.get(type);
    if (entries === undefined) return;
    this.#listeners.set(
      type,
      entries.filter((entry) => entry.listener !== listener),
    );
  }

  #underlying<A>(key: "binaryType" | "protocol" | "extensions" | "bufferedAmount"): A | undefined {
    const socket = this.#socket as unknown as Record<string, A | undefined>;
    return key in socket ? socket[key] : undefined;
  }

  #applyBinaryType(socket: Socket.WebSocketLike): Socket.WebSocketLike {
    if (this.#binaryType !== undefined && "binaryType" in socket) {
      (socket as { binaryType: string }).binaryType = this.#binaryType;
    }
    return socket;
  }

  #attach(socket: Socket.WebSocketLike): Socket.WebSocketLike {
    this.#applyBinaryType(socket);
    for (const type of EVENT_TYPES) {
      socket.addEventListener(type, (event) => this.#handle(socket, type, event));
    }
    return socket;
  }

  #startDirect(): void {
    const open = this.#openDirect;
    const pending = this.#pending;
    if (open === null || pending === null) return;
    this.#openDirect = null;
    clearTimeout(this.#timer);
    try {
      this.#socket = this.#attach(open());
      pending.add(this.#socket);
    } catch {
      // A platform that refuses to construct the direct socket leaves the edge to finish alone.
    }
  }

  #handle(socket: Socket.WebSocketLike, type: EventType, event: Socket.WebSocketEvent): void {
    const pending = this.#pending;
    if (pending === null) {
      if (socket === this.#socket) this.#dispatch(type, event);
      return;
    }
    if (!pending.has(socket)) return;
    if (type === "open") {
      this.#settle();
      this.#socket = socket;
      for (const other of pending) if (other !== socket) closeQuietly(other);
      if (socket === this.#edge) this.#health.succeeded();
      else this.#health.failed(new Error("China edge WebSocket did not open in time"));
      this.#dispatch(type, event);
      return;
    }
    if (type !== "error" && type !== "close") return;
    pending.delete(socket);
    if (socket === this.#edge) {
      this.#health.failed(event);
      this.#startDirect();
    }
    if (pending.size > 0) return;
    // Every candidate failed: the caller sees this one's failure, then its later events.
    this.#settle();
    this.#socket = socket;
    this.#dispatch(type, event);
  }

  #settle(): void {
    clearTimeout(this.#timer);
    this.#pending = null;
    this.#openDirect = null;
  }

  #dispatch(type: EventType, event: Socket.WebSocketEvent): void {
    const entries = this.#listeners.get(type) ?? [];
    if (entries.some((entry) => entry.once)) {
      this.#listeners.set(
        type,
        entries.filter((entry) => !entry.once),
      );
    }
    const handler =
      type === "open"
        ? this.onopen
        : type === "message"
          ? this.onmessage
          : type === "error"
            ? this.onerror
            : this.onclose;
    handler?.call(this, event);
    for (const entry of entries) entry.listener.call(this, event);
  }
}

function closeQuietly(socket: Socket.WebSocketLike): void {
  try {
    socket.close();
  } catch {
    // A socket that never connected may refuse to close; it is dropped either way.
  }
}

/** Wraps a WebSocket constructor service (such as a native module) with the edge route. */
export const withCnEdgeWebSocket =
  (
    route: CnEdgeRoute,
    make: (
      url: string,
      options?: Socket.WebSocketConstructorOptions | undefined,
    ) => Socket.WebSocketLike,
  ) =>
  (url: string, options?: Socket.WebSocketConstructorOptions | undefined): Socket.WebSocketLike => {
    const edgeUrl = directOpens > 0 ? null : route.edgeUrl(url);
    return edgeUrl === null
      ? make(url, options)
      : new CnEdgeWebSocket(url, edgeUrl, (target) => make(target, options), route.health);
  };

/** The global `WebSocket` class with the edge route; other hosts get the platform's own socket. */
function cnEdgeWebSocketClass(
  Platform: typeof globalThis.WebSocket,
  route: CnEdgeRoute,
): typeof globalThis.WebSocket {
  function WebSocket(url: string | URL, ...rest: ReadonlyArray<unknown>) {
    const href = String(url);
    const edgeUrl = directOpens > 0 ? null : route.edgeUrl(href);
    const make = (target: string) =>
      new (Platform as unknown as new (...args: ReadonlyArray<unknown>) => Socket.WebSocketLike)(
        target,
        ...rest,
      );
    return edgeUrl === null ? make(href) : new CnEdgeWebSocket(href, edgeUrl, make, route.health);
  }
  // Platform sockets stay `instanceof WebSocket`.
  WebSocket.prototype = Platform.prototype;
  return Object.assign(WebSocket, {
    CONNECTING: 0,
    OPEN: 1,
    CLOSING: 2,
    CLOSED: 3,
  }) as unknown as typeof globalThis.WebSocket;
}

let installed: CnEdgeRoute | null = null;

/**
 * Routes the global `fetch` and `WebSocket` through the edge. Call once, before anything
 * captures either global; `enabled: false` (`T3CODE_FWAI_CN_EDGE=off`) leaves them alone.
 */
export function installCnEdge(options: { readonly enabled: boolean }): CnEdgeRoute | null {
  if (!options.enabled || installed !== null) return installed;
  const platformFetch = globalThis.fetch;
  if (typeof platformFetch !== "function") return null;
  const route = makeCnEdgeRoute({
    fetch: platformFetch,
    pageOrigin: (globalThis as { location?: { origin?: string } }).location?.origin,
  });
  globalThis.fetch = makeCnEdgeFetch(platformFetch, route);
  if (typeof globalThis.WebSocket === "function") {
    globalThis.WebSocket = cnEdgeWebSocketClass(globalThis.WebSocket, route);
  }
  installed = route;
  return route;
}

/** The installed route, for platform sockets that do not go through the global `WebSocket`. */
export const installedCnEdgeRoute = (): CnEdgeRoute | null => installed;
