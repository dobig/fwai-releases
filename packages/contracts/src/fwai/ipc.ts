export interface DesktopFwaiGatewayRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | null;
}

export interface DesktopFwaiGatewayResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** Extended by upstream's `DesktopBridge`. */
export interface FwaiDesktopBridge {
  /** The serialized gateway session, kept by the main process in the OS keychain (Electron safeStorage). */
  getFwaiAccountSession?: () => Promise<string | null>;
  setFwaiAccountSession?: (value: string) => Promise<void>;
  clearFwaiAccountSession?: () => Promise<void>;
  /**
   * A request to the configured gateway, sent from the main process. The
   * renderer's custom-scheme origin is not on the gateway's CORS allowlist.
   */
  fwaiGatewayFetch?: (request: DesktopFwaiGatewayRequest) => Promise<DesktopFwaiGatewayResponse>;
}
