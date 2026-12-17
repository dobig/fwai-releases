/** A renderer that runs only the sync host (`fwai-sync-host.html`), never shown. */
export interface HiddenHostWindow {
  readonly send: (channel: string, payload: unknown) => void;
  readonly destroy: () => void;
}

export interface HiddenSyncHostInput {
  readonly hasBindings: () => boolean;
  /** An app window, which runs the sync host itself (the main window or another full window). */
  readonly hasAppWindow: () => boolean;
  /** `onGone` fires if the renderer dies or the window goes away; null if it could not open. */
  readonly createWindow: (onGone: () => void) => HiddenHostWindow | null;
  /** Runs `run` after `ms`; returns a cancel. */
  readonly schedule: (ms: number, run: () => void) => () => void;
  readonly log: (message: string, fields?: Record<string, unknown>) => void;
}

/** A crashed host is restarted after this long, so a renderer that dies at load cannot spin. */
export const HIDDEN_HOST_RESPAWN_MS = 10_000;

/**
 * Keeps cloud sync's renderer duties (agent tickets, flush answers) alive while the app runs with
 * every window closed. The hidden host exists only while no app window does and some
 * binding exists, so one renderer at a time hosts sync.
 */
export class HiddenSyncHost {
  private window: HiddenHostWindow | null = null;
  private backgrounded = false;
  private stopped = false;
  private cancelRespawn: (() => void) | null = null;

  private readonly input: HiddenSyncHostInput;

  constructor(input: HiddenSyncHostInput) {
    this.input = input;
  }

  /** The hidden host while it runs: the renderer to ask when no app window exists. */
  get current(): HiddenHostWindow | null {
    return this.window;
  }

  /** Every window closed and the app keeps running. */
  allWindowsClosed(): void {
    if (this.input.hasAppWindow()) return;
    this.backgrounded = true;
    this.reconcile();
  }

  /** A window opened: an app window takes sync back at once. */
  windowOpened(): void {
    if (!this.input.hasAppWindow()) return;
    this.backgrounded = false;
    this.reconcile();
  }

  bindingsChanged(): void {
    this.reconcile();
  }

  stop(): void {
    this.stopped = true;
    this.cancelRespawn?.();
    this.cancelRespawn = null;
    this.close();
  }

  private reconcile(): void {
    const wanted =
      !this.stopped && this.backgrounded && !this.input.hasAppWindow() && this.input.hasBindings();
    if (wanted) this.open();
    else this.close();
  }

  private open(): void {
    if (this.window !== null || this.cancelRespawn !== null) return;
    let created: HiddenHostWindow | null = null;
    const onGone = () => {
      if (created === null || this.window !== created) return;
      this.window = null;
      created.destroy();
      this.respawnLater("hidden sync host went away");
    };
    created = this.input.createWindow(onGone);
    if (created === null) {
      this.respawnLater("hidden sync host could not open");
      return;
    }
    this.window = created;
    this.input.log("hidden sync host started");
  }

  private respawnLater(reason: string): void {
    this.input.log(reason, { retryInMs: HIDDEN_HOST_RESPAWN_MS });
    this.cancelRespawn = this.input.schedule(HIDDEN_HOST_RESPAWN_MS, () => {
      this.cancelRespawn = null;
      this.reconcile();
    });
  }

  private close(): void {
    const window = this.window;
    if (window === null) return;
    this.window = null;
    window.destroy();
    this.input.log("hidden sync host stopped");
  }
}
