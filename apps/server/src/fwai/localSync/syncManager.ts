// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date, effecttsgo/extends-native-error -- A plain state machine driven by Node callbacks, tested with fake timers.
import {
  FWAI_SYNC_DEFAULT_IGNORES,
  type FwaiSyncBinding,
  type FwaiSyncBindingCreateInput,
  type FwaiSyncBindingStatus,
  type FwaiSyncBindingView,
  type FwaiSyncDeletionGuard,
  type FwaiSyncEvent,
  type FwaiSyncFlushResult,
} from "@t3tools/contracts";

import {
  agentUrl,
  type AgentConnection,
  type DialInput,
  FAILURE_EXIT_CODE,
  UploadLimiter,
} from "./agentTransport.ts";
import type { MutagenEngine } from "./mutagenEngine.ts";
import { describeProblem } from "./safetyRules.ts";
import { completedFirstCycle, type MutagenSession, projectStatus } from "./sessionStatus.ts";
import type { ShimSession } from "./shimServer.ts";
import type { BindingSafety, SafetyControls } from "./bindingSafety.ts";
import type { SafetyStore } from "./safetyStore.ts";

/** Persists bindings; the real one writes JSON in the sync directory. */
export interface BindingStore {
  readonly load: () => ReadonlyArray<FwaiSyncBinding>;
  readonly save: (bindings: ReadonlyArray<FwaiSyncBinding>) => void;
}

export interface SyncManagerDeps {
  readonly engine: MutagenEngine;
  readonly store: BindingStore;
  /** The environment's sync agent URL with a fresh ticket, over the cloud link; null if unreachable. */
  readonly requestAgentUrl: (environmentId: string) => Promise<string | null>;
  readonly dial: (input: DialInput) => AgentConnection;
  readonly checkLocalFolder: (path: string) => boolean;
  readonly newId: () => string;
  readonly now?: () => Date;
  readonly log?: (message: string, fields?: Record<string, unknown>) => void;
  /** The account's cloud environment as last known, so other accounts' bindings start held. */
  readonly accountEnvironment?: string | null;
  /** Conflicts, mass-delete protection and git handling; off when absent. */
  readonly safety?: {
    readonly store: SafetyStore;
    readonly make: (
      controls: SafetyControls,
      savedTree: ReadonlyArray<string> | null,
    ) => BindingSafety;
  };
}

/** Safety events kept across restarts, newest last. */
const MAX_EVENTS = 500;
const MAX_UNREPORTED = 200;
const RESUME_RETRY_MS = 2_000;

export class FwaiSyncError extends Error {}

// Mutagen retries a lost endpoint every 15 s on its own; we kick it sooner, backing off so a
// cloud that is really down is not hammered.
const KICK_BACKOFF_MS = [500, 1_000, 2_000, 4_000, 5_000] as const;
// Progress-only updates (staging counts) reach listeners at most this often.
const PROGRESS_EMIT_INTERVAL_MS = 250;
// A connection that stays up this long resets the backoff.
const STABLE_CONNECTION_MS = 30_000;
const CREATE_RETRY_MS = [2_000, 5_000, 15_000, 30_000, 60_000] as const;
const MONITOR_RESTART_MS = 1_000;

interface Entry {
  binding: FwaiSyncBinding;
  session: MutagenSession | null;
  managerError: string | null;
  transportError: string | null;
  readonly limiter: UploadLimiter;
  readonly connections: Set<AgentConnection>;
  /** Shims being served, including those still waiting for a URL. */
  dialing: number;
  stopMonitor: (() => void) | null;
  kickAttempt: number;
  kickTimer: ReturnType<typeof setTimeout> | null;
  createAttempt: number;
  createTimer: ReturnType<typeof setTimeout> | null;
  creating: boolean;
  lastEmitted: string | null;
  lastEmittedState: string | null;
  lastEmittedAt: number;
  emitTimer: ReturnType<typeof setTimeout> | null;
  /** Pausing and resuming to reconnect; the pause is ours, not the user's. */
  kicking: boolean;
  removed: boolean;
  safety: BindingSafety | null;
  resumeTimer: ReturnType<typeof setTimeout> | null;
  pauseChain: Promise<void>;
  /** The paused state our last pause or resume left Mutagen in; null when unknown. */
  enginePaused: boolean | null;
  /** Safety events not yet handed to a flush, so the next agent turn hears of them. */
  unreported: Array<FwaiSyncEvent>;
  /** The environment turned sync away while git runs there. */
  gitCloudBusy: boolean;
}

const statusKey = (status: FwaiSyncBindingStatus) => {
  const { updatedAt: _updatedAt, ...rest } = status;
  return JSON.stringify(rest);
};

export class SyncManager {
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Set<(status: FwaiSyncBindingStatus) => void>();
  private readonly bindingListeners = new Set<() => void>();
  private readonly eventListeners = new Set<(event: FwaiSyncEvent) => void>();
  private events: Array<FwaiSyncEvent> = [];
  private eventCount = 0;
  private running = false;
  /** The signed-in account's cloud environment; bindings for others are held. Null: unknown. */
  private accountEnvironment: string | null = null;
  private readonly now: () => Date;
  private readonly log: (message: string, fields?: Record<string, unknown>) => void;

  private readonly deps: SyncManagerDeps;

  constructor(deps: SyncManagerDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => new Date());
    this.log = deps.log ?? (() => undefined);
    this.accountEnvironment = deps.accountEnvironment ?? null;
  }

  /** Loads bindings and brings Mutagen's sessions in line with them. */
  async start(): Promise<void> {
    this.running = true;
    for (const binding of this.deps.store.load())
      this.entries.set(binding.id, this.makeEntry(binding));
    this.events = [...(this.deps.safety?.store.loadEvents() ?? [])];
    const quitPaused = new Set(this.deps.safety?.store.loadQuitPaused() ?? []);
    this.deps.safety?.store.saveQuitPaused([]);
    const sessions = await this.deps.engine.list();
    for (const session of sessions) {
      const bindingId = session.labels?.["fwai-binding"];
      if (bindingId === undefined || this.entries.has(bindingId)) continue;
      this.log("terminating a sync session without a binding", { bindingId });
      await this.deps.engine.terminate(bindingId).catch(() => undefined);
    }
    for (const entry of this.entries.values()) {
      const session = sessions.find(
        (candidate) => candidate.labels?.["fwai-binding"] === entry.binding.id,
      );
      // Only a session we paused at quit has not synced since its file list was saved.
      this.attachSafety(
        entry,
        session !== undefined && quitPaused.has(entry.binding.id)
          ? (this.deps.safety?.store.loadTree(entry.binding.id) ?? null)
          : null,
      );
      if (session === undefined) {
        this.scheduleCreate(entry, 0);
        continue;
      }
      entry.session = session;
      if (entry.binding.paused && session.paused !== true) {
        await this.deps.engine.pause(entry.binding.id).catch(() => undefined);
      } else if (
        quitPaused.has(entry.binding.id) ||
        entry.safety?.wantsPause() === true ||
        this.dormant(entry)
      ) {
        await this.applyPause(entry);
      }
      this.startMonitor(entry);
      this.emit(entry);
    }
  }

  /**
   * Before quitting: pauses running sessions so the next start can judge what changed while the
   * app was closed before Mutagen syncs it, and saves each folder's file list for that check.
   */
  async prepareStop(): Promise<void> {
    const safety = this.deps.safety;
    if (safety === undefined) return;
    const paused: Array<string> = [];
    for (const entry of this.entries.values()) {
      if (entry.safety !== null)
        safety.store.saveTree(entry.binding.id, entry.safety.treeSnapshot());
      if (entry.session === null || entry.session.paused === true || entry.binding.paused) continue;
      const ok = await this.deps.engine.pause(entry.binding.id).then(
        () => true,
        () => false,
      );
      if (ok) paused.push(entry.binding.id);
    }
    safety.store.saveQuitPaused(paused);
  }

  /** Stops watching; Mutagen's sessions persist with the daemon's data. */
  stop(): void {
    this.running = false;
    for (const entry of this.entries.values()) {
      this.detach(entry, "fwai is quitting");
      entry.safety?.close();
      entry.safety = null;
    }
  }

  list(): ReadonlyArray<FwaiSyncBindingView> {
    return [...this.entries.values()].map((entry) => this.view(entry));
  }

  status(bindingId: string): FwaiSyncBindingStatus {
    return this.project(this.entry(bindingId));
  }

  subscribe(listener: (status: FwaiSyncBindingStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Called after bindings are created, changed or removed. */
  onBindingsChanged(listener: () => void): () => void {
    this.bindingListeners.add(listener);
    return () => this.bindingListeners.delete(listener);
  }

  async create(input: FwaiSyncBindingCreateInput): Promise<FwaiSyncBindingView> {
    if (!this.deps.checkLocalFolder(input.localPath)) {
      throw new FwaiSyncError(`${input.localPath} is not a folder on this computer.`);
    }
    for (const { binding } of this.entries.values()) {
      if (binding.localPath === input.localPath) {
        throw new FwaiSyncError(`${input.localPath} is already synced.`);
      }
      if (
        binding.environmentId === input.environmentId &&
        binding.remotePath === input.remotePath
      ) {
        throw new FwaiSyncError(`${input.remotePath} already has a local folder.`);
      }
    }
    const binding: FwaiSyncBinding = {
      id: this.deps.newId(),
      localPath: input.localPath,
      environmentId: input.environmentId,
      ...(input.remoteProjectId === undefined ? {} : { remoteProjectId: input.remoteProjectId }),
      remotePath: input.remotePath,
      ignores: input.ignores ?? FWAI_SYNC_DEFAULT_IGNORES,
      uploadLimitBytesPerSecond: input.uploadLimitBytesPerSecond ?? null,
      paused: false,
      createdAt: this.now().toISOString(),
      initialSyncedAt: null,
    };
    const entry = this.makeEntry(binding);
    this.entries.set(binding.id, entry);
    this.persist();
    this.attachSafety(entry, null);
    this.scheduleCreate(entry, 0);
    return this.view(entry);
  }

  async pause(bindingId: string): Promise<void> {
    const entry = this.entry(bindingId);
    this.update(entry, { paused: true });
    this.clearTimers(entry);
    await this.applyPause(entry);
    this.emit(entry);
  }

  async resume(bindingId: string): Promise<void> {
    const entry = this.entry(bindingId);
    this.update(entry, { paused: false });
    if (entry.session === null) this.scheduleCreate(entry, 0);
    // A safety hold, or another account's binding, outlasts the user's resume.
    else if (entry.safety?.wantsPause() !== true) await this.applyPause(entry);
    this.emit(entry);
  }

  /** Lets held deletions reach the cloud. */
  async confirmDeletions(bindingId: string): Promise<void> {
    const entry = this.entry(bindingId);
    entry.safety?.confirmDeletions();
    await this.applyPause(entry);
  }

  /** Brings held deletions back from the cloud instead. */
  async discardDeletions(bindingId: string): Promise<void> {
    const entry = this.entry(bindingId);
    await entry.safety?.discardDeletions();
    await this.applyPause(entry);
  }

  setDeletionGuard(bindingId: string, guard: FwaiSyncDeletionGuard | null): void {
    const entry = this.entry(bindingId);
    const { deletionGuard: _previous, ...rest } = entry.binding;
    entry.binding = guard === null ? rest : { ...rest, deletionGuard: guard };
    this.persist();
  }

  /** Recent safety events, newest last. */
  listEvents(bindingId?: string): ReadonlyArray<FwaiSyncEvent> {
    return bindingId === undefined
      ? this.events
      : this.events.filter((event) => event.bindingId === bindingId);
  }

  subscribeEvents(listener: (event: FwaiSyncEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  /** Terminates the session and forgets the binding; neither folder is touched. */
  async remove(bindingId: string): Promise<void> {
    const entry = this.entry(bindingId);
    entry.removed = true;
    this.detach(entry, "sync was turned off");
    entry.safety?.close();
    entry.safety = null;
    this.deps.safety?.store.removeTree(bindingId);
    this.entries.delete(bindingId);
    this.persist();
    await this.deps.engine.terminate(bindingId).catch(() => undefined);
  }

  setUploadLimit(bindingId: string, bytesPerSecond: number | null): void {
    const entry = this.entry(bindingId);
    this.update(entry, { uploadLimitBytesPerSecond: bytesPerSecond });
    entry.limiter.setLimit(bytesPerSecond);
  }

  /**
   * Forces a scan on both sides and waits for the cycle, so the cloud has what was saved locally
   * before this call, as a barrier before an agent turn. Answers `flushed: false` at once when the session is not connected.
   */
  async flush(bindingId: string): Promise<FwaiSyncFlushResult> {
    const entry = this.entry(bindingId);
    const session = entry.session;
    const connected =
      session !== null &&
      session.paused !== true &&
      session.alpha.connected === true &&
      session.beta.connected === true;
    if (!connected || entry.binding.paused) {
      return {
        bindingId,
        flushed: false,
        status: this.project(entry),
        events: this.takeEvents(entry),
      };
    }
    await this.deps.engine.flush(bindingId);
    return {
      bindingId,
      flushed: true,
      status: this.project(entry),
      events: this.takeEvents(entry),
    };
  }

  /**
   * The network or route changed (interfaces, wake from sleep): check live connections now
   * instead of waiting for the keepalive, and retry lost ones without Mutagen's 15 s wait.
   */
  networkChanged(): void {
    for (const entry of this.entries.values()) {
      for (const connection of entry.connections) connection.probe();
      if (entry.binding.paused || this.dormant(entry)) continue;
      entry.kickAttempt = 0;
      if (entry.kickTimer !== null) clearTimeout(entry.kickTimer);
      entry.kickTimer = null;
      if (entry.session === null) this.scheduleCreate(entry, 0);
      else if (this.reconnecting(entry)) this.scheduleKick(entry, 0);
    }
  }

  /**
   * The signed-in account's cloud environment. Bindings made for another environment (an account
   * used before on this computer) are kept but held paused, so this account's credentials never
   * reach them; they run again when their account signs back in. Null leaves things as they are.
   */
  async setAccountEnvironment(environmentId: string | null): Promise<void> {
    if (environmentId === null || environmentId === this.accountEnvironment) return;
    this.accountEnvironment = environmentId;
    for (const entry of this.entries.values()) {
      if (this.dormant(entry)) {
        this.clearTimers(entry);
        for (const connection of entry.connections) connection.close("another account signed in");
      } else if (entry.session === null) {
        if (!entry.binding.paused) this.scheduleCreate(entry, 0);
        continue;
      }
      await this.applyPause(entry);
      this.emit(entry);
    }
  }

  /** Whether the binding runs for the signed-in account. */
  isActive(bindingId: string): boolean {
    const entry = this.entries.get(bindingId);
    return entry !== undefined && !this.dormant(entry);
  }

  /**
   * Re-reads the binding's local folder now and judges what changed, without waiting for the
   * watcher and without taking deletions as the cloud's own: for the barrier after a local command
   * ran, where every change is the command's. Returns the hold it left, if any.
   * `baseline` only re-reads the folder, for the barrier before a command (no deletion counted).
   */
  rescanLocal(
    bindingId: string,
    mode: "judge" | "baseline" = "judge",
  ): FwaiSyncBindingStatus["hold"] {
    const entry = this.entry(bindingId);
    if (entry.safety !== null) {
      if (mode === "baseline") entry.safety.rescanBaseline();
      else entry.safety.rescanNow();
    }
    return this.project(entry).hold ?? null;
  }

  /** Serves one `ssh` the daemon started: bridges it to the binding's environment. */
  handleShimSession(session: ShimSession): void {
    const refuse = (message: string) => {
      session.writeStderr(`${message}\n`);
      session.exit(FAILURE_EXIT_CODE);
    };
    const invocation = session.invocation;
    if (invocation.kind === "refused") return refuse(invocation.reason);
    const entry = this.entries.get(invocation.bindingId);
    if (entry === undefined || !this.running) return refuse("fwai sync: unknown binding.");
    if (this.dormant(entry)) return refuse("fwai sync: this folder belongs to another account.");
    entry.dialing++;
    let counted = true;
    session.onClose(() => {
      if (counted) entry.dialing--;
      counted = false;
    });
    void this.deps.requestAgentUrl(entry.binding.environmentId).then(
      (base) => {
        if (entry.removed || !this.running) return refuse("fwai sync: sync was turned off.");
        if (base === null) {
          const message =
            "the cloud environment is not reachable from this computer right now (is fwai signed in with routing through the fwai Gateway on?)";
          this.setTransportError(entry, message);
          this.scheduleKick(entry);
          return refuse(`fwai sync: ${message}`);
        }
        let openedAt: number | null = null;
        const connection = this.deps.dial({
          url: agentUrl(base, {
            mutagenVersion: invocation.agentVersion,
            logLevel: invocation.logLevel,
          }),
          session,
          limiter: entry.limiter,
          onOpen: () => {
            openedAt = Date.now();
            entry.gitCloudBusy = false;
            this.setTransportError(entry, null);
          },
          onFailure: (message, code) => {
            entry.gitCloudBusy = code === "git_busy";
            this.setTransportError(entry, message);
          },
        });
        entry.connections.add(connection);
        session.onClose(() => {
          entry.connections.delete(connection);
          if (openedAt !== null && Date.now() - openedAt >= STABLE_CONNECTION_MS) {
            entry.kickAttempt = 0;
          }
          if (!entry.removed && this.running && !entry.binding.paused) this.scheduleKick(entry);
        });
      },
      () => refuse("fwai sync: could not reach the cloud environment."),
    );
  }

  private makeEntry(binding: FwaiSyncBinding): Entry {
    return {
      binding,
      session: null,
      managerError: null,
      transportError: null,
      limiter: new UploadLimiter(binding.uploadLimitBytesPerSecond),
      connections: new Set(),
      dialing: 0,
      stopMonitor: null,
      kickAttempt: 0,
      kickTimer: null,
      createAttempt: 0,
      createTimer: null,
      creating: false,
      lastEmitted: null,
      lastEmittedState: null,
      lastEmittedAt: 0,
      emitTimer: null,
      kicking: false,
      removed: false,
      safety: null,
      resumeTimer: null,
      pauseChain: Promise.resolve(),
      enginePaused: null,
      unreported: [],
      gitCloudBusy: false,
    };
  }

  private dormant(entry: Entry) {
    return (
      this.accountEnvironment !== null && entry.binding.environmentId !== this.accountEnvironment
    );
  }

  private takeEvents(entry: Entry) {
    return entry.unreported.splice(0);
  }

  private attachSafety(entry: Entry, savedTree: ReadonlyArray<string> | null) {
    const safety = this.deps.safety;
    if (safety === undefined || entry.safety !== null) return;
    const id = entry.binding.id;
    const controls: SafetyControls = {
      binding: () => entry.binding,
      pauseChanged: () => void this.applyPause(entry),
      trigger: () => {
        if (entry.session === null || entry.removed) return;
        void (this.deps.engine.trigger ?? this.deps.engine.flush)(id).catch(() => undefined);
      },
      reset: async () => {
        if (entry.session !== null) await this.deps.engine.reset?.(id);
      },
      emitEvent: (event) => this.recordEvent(id, event),
      statusChanged: () => this.emit(entry),
      log: this.log,
    };
    entry.safety = safety.make(controls, savedTree);
    entry.safety.start();
  }

  /** Pauses or resumes the session so it matches the user's pause and any safety hold. */
  /**
   * Pauses or resumes the session so it matches the user's pause and any safety hold. Runs one at
   * a time per binding and reads Mutagen's own paused flag, since the monitor's lags behind.
   */
  private applyPause(entry: Entry): Promise<void> {
    const next = entry.pauseChain.then(() => this.syncPause(entry));
    entry.pauseChain = next.catch(() => undefined);
    return next;
  }

  private async pausedNow(entry: Entry) {
    if (entry.enginePaused !== null) return entry.enginePaused;
    const sessions = await this.deps.engine.list().catch(() => null);
    const found = sessions?.find(
      (candidate) => candidate.labels?.["fwai-binding"] === entry.binding.id,
    );
    return found === undefined ? entry.session?.paused === true : found.paused === true;
  }

  private async syncPause(entry: Entry) {
    if (entry.session === null || entry.removed) return;
    const wanted =
      entry.binding.paused || entry.safety?.wantsPause() === true || this.dormant(entry);
    if (wanted === (await this.pausedNow(entry))) return;
    const id = entry.binding.id;
    const applied = await (wanted ? this.deps.engine.pause(id) : this.deps.engine.resume(id)).then(
      () => true,
      (error: unknown) => {
        this.log("applying a sync pause failed", { bindingId: id, error: String(error) });
        return false;
      },
    );
    // What Mutagen is left in after a failure is unknown: ask it next time.
    entry.enginePaused = applied ? wanted : null;
    // Resuming fails while the environment turns sync away (git running there); try again.
    if (!applied && !wanted) this.scheduleResumeRetry(entry);
    // Until the monitor's next report, so the status shows the pause at once.
    if (applied && entry.session !== null) entry.session = { ...entry.session, paused: wanted };
    this.emit(entry);
  }
  /**
   * A refused resume (git running in the environment) leaves Mutagen halted, sometimes without
   * a paused flag or a monitor update to act on: pause and resume again until it connects.
   */
  private scheduleResumeRetry(entry: Entry) {
    entry.resumeTimer ??= setTimeout(() => {
      entry.resumeTimer = null;
      if (entry.removed || !this.running) return;
      const id = entry.binding.id;
      const retry = async () => {
        if (
          entry.session === null ||
          entry.binding.paused ||
          entry.safety?.wantsPause() === true ||
          this.dormant(entry)
        ) {
          return;
        }
        // Connected again by now (a kick or Mutagen's own retry): leave the live session alone.
        const live = entry.session;
        if (live.paused !== true && live.alpha.connected === true && live.beta.connected === true) {
          entry.enginePaused = false;
          return;
        }
        await this.deps.engine.pause(id).catch(() => undefined);
        const resumed = await this.deps.engine.resume(id).then(
          () => true,
          () => false,
        );
        entry.enginePaused = resumed ? false : null;
        if (!resumed) this.scheduleResumeRetry(entry);
        this.emit(entry);
      };
      entry.pauseChain = entry.pauseChain.then(retry).catch(() => undefined);
    }, RESUME_RETRY_MS);
  }

  private recordEvent(bindingId: string, input: Parameters<SafetyControls["emitEvent"]>[0]) {
    const event = {
      ...input,
      id: `${this.now().getTime().toString(36)}-${(this.eventCount++).toString(36)}`,
      bindingId,
      at: this.now().toISOString(),
    } as FwaiSyncEvent;
    this.events.push(event);
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    const entry = this.entries.get(bindingId);
    if (entry !== undefined && event.type !== "problem") {
      entry.unreported.push(event);
      if (entry.unreported.length > MAX_UNREPORTED) entry.unreported.shift();
    }
    try {
      this.deps.safety?.store.saveEvents(this.events);
    } catch (error) {
      this.log("saving sync events failed", { error: String(error) });
    }
    for (const listener of this.eventListeners) listener(event);
  }

  /** Mutagen cannot reach the cloud, whatever the safety layer shows on top. */
  private reconnecting(entry: Entry) {
    return this.projectRaw(entry).state === "reconnecting";
  }

  private entry(bindingId: string): Entry {
    const entry = this.entries.get(bindingId);
    if (entry === undefined) throw new FwaiSyncError(`No sync binding ${bindingId}.`);
    return entry;
  }

  private update(entry: Entry, patch: Partial<FwaiSyncBinding>) {
    entry.binding = { ...entry.binding, ...patch };
    this.persist();
  }

  private persist() {
    this.deps.store.save([...this.entries.values()].map((entry) => entry.binding));
    for (const listener of this.bindingListeners) listener();
  }

  private view(entry: Entry): FwaiSyncBindingView {
    return { binding: entry.binding, status: this.project(entry) };
  }

  private project(entry: Entry): FwaiSyncBindingStatus {
    const status = this.projectRaw(entry);
    const local = entry.safety?.hold() ?? null;
    const hold = local ?? (entry.gitCloudBusy ? { reason: "git-cloud" as const } : null);
    const problems = status.problems.map((problem) => describeProblem(problem));
    if (hold === null) return { ...status, problems, hold: null };
    return {
      ...status,
      problems,
      hold,
      state: status.state === "error" || status.state === "unavailable" ? status.state : "paused",
    };
  }

  private projectRaw(entry: Entry): FwaiSyncBindingStatus {
    const session =
      entry.kicking && entry.session?.paused === true
        ? { ...entry.session, paused: false }
        : entry.session;
    return projectStatus({
      bindingId: entry.binding.id,
      session,
      bindingPaused: entry.binding.paused || this.dormant(entry),
      initialSyncDone: entry.binding.initialSyncedAt !== null,
      // A transport failure explains a session stuck reconnecting better than Mutagen does.
      managerError:
        entry.managerError ??
        (session !== null && session.beta.connected !== true ? entry.transportError : null),
      now: this.now().toISOString(),
    });
  }

  private emit(entry: Entry) {
    if (entry.removed) return;
    const status = this.project(entry);
    const key = statusKey(status);
    if (key === entry.lastEmitted) return;
    const now = Date.now();
    const wait = entry.lastEmittedAt + PROGRESS_EMIT_INTERVAL_MS - now;
    if (status.state === entry.lastEmittedState && wait > 0) {
      entry.emitTimer ??= setTimeout(() => {
        entry.emitTimer = null;
        this.emit(entry);
      }, wait);
      return;
    }
    if (entry.emitTimer !== null) clearTimeout(entry.emitTimer);
    entry.emitTimer = null;
    entry.lastEmitted = key;
    entry.lastEmittedState = status.state;
    entry.lastEmittedAt = now;
    for (const listener of this.listeners) listener(status);
  }

  private setTransportError(entry: Entry, message: string | null) {
    entry.transportError = message;
    this.emit(entry);
  }

  private clearTimers(entry: Entry) {
    if (entry.kickTimer !== null) clearTimeout(entry.kickTimer);
    if (entry.createTimer !== null) clearTimeout(entry.createTimer);
    if (entry.emitTimer !== null) clearTimeout(entry.emitTimer);
    if (entry.resumeTimer !== null) clearTimeout(entry.resumeTimer);
    entry.resumeTimer = null;
    entry.kickTimer = null;
    entry.createTimer = null;
    entry.emitTimer = null;
  }

  private detach(entry: Entry, reason: string) {
    this.clearTimers(entry);
    entry.stopMonitor?.();
    entry.stopMonitor = null;
    for (const connection of entry.connections) connection.close(reason);
    entry.connections.clear();
  }

  private scheduleCreate(entry: Entry, delayMs?: number) {
    if (entry.creating || entry.removed || !this.running || this.dormant(entry)) return;
    if (entry.createTimer !== null) clearTimeout(entry.createTimer);
    const delay =
      delayMs ??
      CREATE_RETRY_MS[Math.min(Math.max(entry.createAttempt - 1, 0), CREATE_RETRY_MS.length - 1)]!;
    entry.createTimer = setTimeout(() => {
      entry.createTimer = null;
      void this.createSession(entry);
    }, delay);
  }

  private async createSession(entry: Entry) {
    if (entry.creating || entry.removed || !this.running) return;
    entry.creating = true;
    entry.managerError = null;
    this.emit(entry);
    let failed = false;
    try {
      await this.deps.engine.create(
        this.dormant(entry) ? { ...entry.binding, paused: true } : entry.binding,
      );
      entry.createAttempt = 0;
      if (entry.removed) {
        await this.deps.engine.terminate(entry.binding.id).catch(() => undefined);
        return;
      }
      this.startMonitor(entry);
    } catch (error) {
      entry.createAttempt++;
      entry.managerError =
        entry.transportError ?? (error instanceof Error ? error.message : String(error));
      this.log("creating a sync session failed", {
        bindingId: entry.binding.id,
        error: entry.managerError,
      });
      failed = true;
    } finally {
      entry.creating = false;
      if (failed && !entry.binding.paused) this.scheduleCreate(entry);
      this.emit(entry);
    }
  }

  private startMonitor(entry: Entry) {
    if (entry.stopMonitor !== null || entry.removed || !this.running) return;
    entry.stopMonitor = this.deps.engine.monitor(
      entry.binding.id,
      (session) => this.onSession(entry, session),
      () => {
        entry.stopMonitor = null;
        if (entry.removed || !this.running) return;
        setTimeout(() => this.startMonitor(entry), MONITOR_RESTART_MS);
      },
    );
  }

  private onSession(entry: Entry, session: MutagenSession | null) {
    entry.session = session;
    entry.safety?.onSession(session);
    if (session !== null) entry.managerError = null;
    if (session !== null && completedFirstCycle(session)) {
      entry.kickAttempt = 0;
      if (entry.binding.initialSyncedAt === null) {
        this.update(entry, { initialSyncedAt: this.now().toISOString() });
      }
    }
    this.emit(entry);
    if (
      !entry.binding.paused &&
      !this.dormant(entry) &&
      entry.dialing === 0 &&
      this.reconnecting(entry)
    ) {
      this.scheduleKick(entry);
    }
  }

  /** Pause and resume make Mutagen reconnect at once instead of after its 15 s retry delay. */
  private scheduleKick(entry: Entry, delayMs?: number) {
    if (entry.kickTimer !== null || entry.removed || !this.running) return;
    const delay =
      delayMs ?? KICK_BACKOFF_MS[Math.min(entry.kickAttempt, KICK_BACKOFF_MS.length - 1)]!;
    entry.kickAttempt++;
    entry.kickTimer = setTimeout(() => {
      entry.kickTimer = null;
      if (entry.removed || !this.running || entry.binding.paused || entry.session === null) return;
      if (this.dormant(entry)) return;
      if (!this.reconnecting(entry)) return;
      // Mutagen is dialing through a shim right now; pausing would cut that attempt.
      if (entry.dialing > 0) return;
      const id = entry.binding.id;
      const kick = async () => {
        if (entry.binding.paused || entry.safety?.wantsPause() === true || this.dormant(entry)) {
          return;
        }
        entry.kicking = true;
        const failed = await this.deps.engine
          .pause(id)
          .then(() => this.deps.engine.resume(id))
          .then(
            () => false,
            (error: unknown) => {
              this.log("reconnecting a sync session failed", {
                bindingId: id,
                error: String(error),
              });
              return true;
            },
          );
        entry.kicking = false;
        entry.enginePaused = failed ? null : false;
        // A refused resume leaves Mutagen paused, where no kick reaches it: keep resuming.
        if (failed) this.scheduleResumeRetry(entry);
        this.emit(entry);
      };
      // In line with pauses and resumes, so a user pause that lands mid-kick wins.
      entry.pauseChain = entry.pauseChain.then(kick).catch(() => undefined);
    }, delay);
  }
}
