import type { FwaiDesktopHotUpdateBridge } from "./desktopHotUpdate.ts";
import type { FwaiSyncDesktopBridge } from "./sync.ts";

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

/** What closing the last window does; Windows and Linux only. */
export interface FwaiDesktopTrayBridge {
  getWindowCloseBehavior: () => Promise<{
    /** False on macOS, which keeps its own close behavior. */
    readonly supported: boolean;
    /** Off by default: the app stays in the tray. */
    readonly quitOnWindowClose: boolean;
  }>;
  setQuitOnWindowClose: (quitOnWindowClose: boolean) => Promise<void>;
  /**
   * Fires when a system notification or the tray asks for the notification center, including a
   * request made before this window opened. `itemId` is the notification to show, if any.
   */
  onOpenNotifications?: (listener: (itemId: string | null) => void) => () => void;
}

/** Extended by upstream's `DesktopBridge`. */
export interface FwaiDesktopBridge {
  /** The serialized gateway session, kept by the main process in the OS keychain (Electron safeStorage). */
  getFwaiAccountSession?: () => Promise<string | null>;
  setFwaiAccountSession?: (value: string) => Promise<void>;
  clearFwaiAccountSession?: () => Promise<void>;
  /** False when Electron safeStorage cannot encrypt (on Linux: no Secret Service or KWallet). */
  getFwaiSecureStorageAvailable?: () => Promise<boolean>;
  /**
   * A request to the configured gateway, sent from the main process. The
   * renderer's custom-scheme origin is not on the gateway's CORS allowlist.
   */
  fwaiGatewayFetch?: (request: DesktopFwaiGatewayRequest) => Promise<DesktopFwaiGatewayResponse>;
  /** Cloud sync of local folders; absent on builds without it. */
  fwaiSync?: FwaiSyncDesktopBridge;
  /** Tray and window close behavior; absent on builds without it. */
  fwaiTray?: FwaiDesktopTrayBridge;
  /** Hot updates of the web client and local server; absent on builds without them. */
  fwaiHotUpdate?: FwaiDesktopHotUpdateBridge;
}
