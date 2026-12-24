// fwai: the sync tools, from a tool call through the real sync services: a computer's own
// sync (FwaiLocalSync over a fake Mutagen), a cloud environment driving it down the computer's
// channel (or an older computer's), its workspace history, and only the owner's runs let in.
// oxlint-disable effecttsgo/node-builtin-import -- Builds real folders to snapshot.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  EnvironmentId,
  type FwaiLocalSyncedFolder,
  FwaiLocalDeviceId,
  type FwaiNotificationServerMessage,
  FwaiSyncManageToolResult,
  FwaiSyncSnapshotsToolResult,
  FwaiSyncStatusToolResult,
  type FwaiSyncBinding,
  type FwaiSyncHold,
  type FwaiSyncServeInput,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { agentMcpToolName, FWAI_MCP_TOOLS } from "@t3tools/shared/fwaiMcpNames";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { McpSchema, McpServer } from "effect/ai";

import * as HostPowerMonitor from "../../../background/HostPowerMonitor.ts";
import * as ServerConfig from "../../../config.ts";
import * as FwaiLocalDevice from "../../../fwai/localDevice/FwaiLocalDevice.ts";
import type { BindingSafety, SafetyControls } from "../../../fwai/localSync/bindingSafety.ts";
import * as FwaiLocalSync from "../../../fwai/localSync/FwaiLocalSync.ts";
import type { MutagenEngine } from "../../../fwai/localSync/mutagenEngine.ts";
import { runCloudCommand, serveCloudCommands } from "../../../fwai/localSync/cloudManage.ts";
import { memorySafetyStore } from "../../../fwai/localSync/safetyStore.ts";
import type { MutagenSession } from "../../../fwai/localSync/sessionStatus.ts";
import { SyncManager } from "../../../fwai/localSync/syncManager.ts";
import * as FwaiNotificationCenter from "../../../fwai/notifications/FwaiNotificationCenter.ts";
import * as FwaiSyncBarrier from "../../../fwai/sync/FwaiSyncBarrier.ts";
import * as FwaiSyncManageHub from "../../../fwai/sync/FwaiSyncManageHub.ts";
import * as FwaiSyncSnapshots from "../../../fwai/sync/FwaiSyncSnapshots.ts";
import { FWAI_SYNC_IGNORES_VERSION } from "../../../fwai/sync/settle/fileClasses.ts";
import * as FwaiPeerLinksOff from "../../../fwai/peerLinksOff.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import type { FwaiCallerRun } from "../chatBotCaller.ts";
import { COLLABORATOR_TOOL_REFUSAL } from "../collaboratorGate.ts";
import * as GroupChatGate from "../groupChatGate.ts";
import * as FwaiSyncHandlers from "./handlers.ts";
import { FwaiSyncToolkit } from "./tools.ts";

const ACCOUNT = EnvironmentId.make("env-cloud");
const DEVICE = FwaiLocalDeviceId.make("0b5f1f0e-9a51-4d6c-8e57-1f3c2a9d7b10");
const threadId = ThreadId.make("thread-sync");

const scopeOf = (
  fwaiRun?: FwaiCallerRun,
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability> = ["orchestration"],
): McpInvocationContext.McpInvocationScope => ({
  environmentId: ACCOUNT,
  requestNamespace: "session-sync",
  thread: {
    threadId,
    providerSessionId: "session-sync",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(capabilities),
  issuedAt: 1,
  ...(fwaiRun === undefined ? {} : { fwaiRun }),
});
const owner = scopeOf();
const colleague = scopeOf({ actingAccountId: "mallory" });
/** A credential for the preview tools only. */
const previewOnly = scopeOf(undefined, ["preview"]);
const groupChat = scopeOf({
  originBotDeliveryId: "delivery-1",
  botDeliveryId: "delivery-1",
  groupChat: {
    threadId,
    projectId: ProjectId.make("project-sync"),
    worktreePath: null,
    runtimeMode: "full-access",
  },
});

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "sync-tools-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "sync-tools-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

interface Answer {
  readonly isError: boolean;
  readonly text: string;
  readonly data: unknown;
}

/** A successful answer, read with its action's result schema. */
const ok =
  <A>(decode: (input: unknown) => A) =>
  (answer: Answer): A => {
    expect(answer.isError, answer.text).toBe(false);
    return decode(answer.data);
  };
const [ComputerStatus, CloudStatus] = FwaiSyncStatusToolResult.members;
const [Folder, Removed, Flush, Flushed, DoneOn] = FwaiSyncManageToolResult.members;
const [Snapshots, Versions, Snapshot, Restored] = FwaiSyncSnapshotsToolResult.members;
const asComputer = ok(Schema.decodeUnknownSync(ComputerStatus));
const asCloud = ok(Schema.decodeUnknownSync(CloudStatus));
const asFolder = ok(Schema.decodeUnknownSync(Folder));
const asRemoved = ok(Schema.decodeUnknownSync(Removed));
const asFlush = ok(Schema.decodeUnknownSync(Flush));
const asFlushed = ok(Schema.decodeUnknownSync(Flushed));
const asDoneOn = ok(Schema.decodeUnknownSync(DoneOn));
const asSnapshots = ok(Schema.decodeUnknownSync(Snapshots));
const asVersions = ok(Schema.decodeUnknownSync(Versions));
const asSnapshot = ok(Schema.decodeUnknownSync(Snapshot));
const asRestored = ok(Schema.decodeUnknownSync(Restored));

const call = (
  name: string,
  args: Record<string, unknown>,
  scope: McpInvocationContext.McpInvocationScope = owner,
) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = (yield* server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.orDie,
      )) as McpSchema.CallToolResult;
    return {
      isError: result.isError === true,
      text: result.content.map((part) => ("text" in part ? part.text : "")).join(""),
      data: result.structuredContent,
    } satisfies Answer;
  });

/** The tools as the server registers them, over `services`. */
const toolsOver = <E, R>(services: Layer.Layer<R, E>) =>
  McpHttpServer.toolkitRegistration(FwaiSyncToolkit, FwaiSyncHandlers.layer).pipe(
    Layer.provide(Layer.succeed(FwaiPeerLinksOff.DisabledMcpTools, new Set<string>())),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
    Layer.provideMerge(services),
    Layer.provideMerge(NodeServices.layer),
  );

// A computer: FwaiLocalSync with Mutagen faked, and a safety layer whose hold the test sets.

class FakeSafety {
  heldFor: FwaiSyncHold | null = null;
  readonly controls: SafetyControls;
  constructor(controls: SafetyControls) {
    this.controls = controls;
  }
  start = () => undefined;
  close = () => undefined;
  treeSnapshot = () => [];
  wantsPause = () => this.heldFor !== null;
  hold = () => this.heldFor;
  onSession = () => undefined;
  confirmDeletions = () => {
    this.controls.emitEvent({ type: "deletions-confirmed", deletions: 40 });
    this.heldFor = null;
  };
  discardDeletions = async () => {
    this.controls.emitEvent({ type: "deletions-discarded", deletions: 40 });
    this.heldFor = null;
  };
  flushPending = () => undefined;
  recheckGit = () => undefined;
  inHandoff = () => false;
  settles = () => true;
  settleNow = async () => undefined;
  rescanBaseline = () => this.heldFor;
  rescanNow = () => this.heldFor;
  beginHandoff = () => undefined;
  armHandoffTimeout = () => undefined;
  endHandoff = () => undefined;
}

/** This computer's sync: on over a fake Mutagen, or off, as in a cloud environment. */
const localSync = (on: boolean) =>
  Effect.gen(function* () {
    const sessions = new Map<string, MutagenSession>();
    const safeties = new Map<string, FakeSafety>();
    const restored: Array<string> = [];
    let ids = 0;
    const engine: MutagenEngine = {
      version: "0.18.1",
      list: async () => [...sessions.values()],
      create: async (binding: FwaiSyncBinding) => {
        sessions.set(binding.id, {
          identifier: `sync_${binding.id}`,
          labels: { "fwai-binding": binding.id, "fwai-ignores": FWAI_SYNC_IGNORES_VERSION },
          status: "watching",
          successfulCycles: 1,
          paused: binding.paused,
          alpha: { connected: true },
          beta: { connected: true },
        });
      },
      pause: async (id) => {
        const session = sessions.get(id);
        if (session !== undefined) sessions.set(id, { ...session, paused: true });
      },
      resume: async (id) => {
        const session = sessions.get(id);
        if (session !== undefined) sessions.set(id, { ...session, paused: false });
      },
      terminate: async (id) => void sessions.delete(id),
      flush: async () => undefined,
      monitor: (id, onSession) => {
        onSession(sessions.get(id) ?? null);
        return () => undefined;
      },
    };
    const account = yield* SubscriptionRef.make<EnvironmentId | null>(ACCOUNT);
    const folders = yield* Queue.unbounded<ReadonlyArray<FwaiLocalSyncedFolder>>();
    const device = FwaiLocalDevice.FwaiLocalDevice.of({
      state: Effect.die("unused"),
      changes: Stream.die("unused"),
      setEnabled: () => Effect.die("unused"),
      deviceId: DEVICE,
      links: Stream.make(null),
      accountEnvironment: SubscriptionRef.changes(account),
      setSyncedFolders: (next) => Queue.offer(folders, next).pipe(Effect.asVoid),
      setSyncRescan: () => Effect.void,
      auditList: () => Effect.die("unused"),
    });
    const sync = FwaiLocalSync.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(FwaiLocalDevice.FwaiLocalDevice, device),
          Layer.succeed(
            HostPowerMonitor.HostPowerMonitor,
            HostPowerMonitor.HostPowerMonitor.of({
              snapshot: Effect.die("unused"),
              report: () => Effect.void,
              streamChanges: Stream.never,
            }),
          ),
          Layer.succeed(FwaiLocalSync.SyncRuntimeStarter, async (input) => {
            const manager = new SyncManager({
              engine,
              store: { load: () => [], save: () => undefined },
              requestAgentUrl: input.requestAgentUrl,
              dial: () => ({ probe: () => undefined, close: () => undefined }),
              checkLocalFolder: () => true,
              newId: () => `binding${String(++ids).padStart(4, "0")}`,
              accountEnvironment: ACCOUNT,
              restoreCopy: async (_binding, copy) => void restored.push(copy.id),
              safety: {
                store: memorySafetyStore(),
                make: (controls) => {
                  const safety = new FakeSafety(controls);
                  safeties.set(controls.binding().id, safety);
                  return safety as unknown as BindingSafety;
                },
              },
            });
            manager.onBindingsChanged(input.onBindingsChanged);
            await manager.start();
            return {
              manager,
              version: "0.18.1",
              daemonPid: undefined,
              stop: async () => manager.stop(),
            };
          }),
          Layer.succeed(
            HostProcess.Environment,
            on
              ? {
                  [FwaiLocalSync.FWAI_SYNC_IN_SERVER_ENV]: "1",
                  // Any file that exists stands in for the bundled Mutagen; the runtime is fake.
                  [FwaiLocalSync.FWAI_MUTAGEN_PATH_ENV]: process.execPath,
                }
              : {},
          ),
          Layer.succeed(HostProcess.Platform, "darwin"),
          Layer.effect(
            ServerConfig.ServerConfig,
            Effect.map(ServerConfig.ServerConfig, (config) => ({
              ...config,
              mode: "desktop" as const,
            })),
          ).pipe(
            Layer.provide(
              ServerConfig.layerTest(process.cwd(), { prefix: "fwai-sync-tools-test-" }),
            ),
          ),
        ),
      ),
      Layer.provideMerge(NodeServices.layer),
    );
    return { sync, folders, safeties, restored };
  });

/** The environment's cloud side, real over SQLite; a workspace root makes it a cloud environment. */
const cloudSide = (
  workspace: string | null,
  storeDir: string,
  syncedRoots: ReadonlyArray<string>,
) =>
  Layer.mergeAll(
    Layer.effect(FwaiSyncBarrier.FwaiSyncBarrier, FwaiSyncBarrier.make),
    Layer.effect(
      FwaiNotificationCenter.FwaiNotificationCenter,
      FwaiNotificationCenter.make({ cloud: workspace !== null }),
    ),
    FwaiSyncManageHub.layer,
    Layer.effect(
      FwaiSyncSnapshots.FwaiSyncSnapshots,
      FwaiSyncSnapshots.make({
        workspaceRoot: workspace,
        storeDir,
        intervalMinutes: 0,
        keepDays: 7,
        maxBytes: 1_000_000,
        syncedRoots: Effect.succeed(syncedRoots),
      }),
    ),
  ).pipe(
    Layer.provideMerge(Layer.merge(SqlitePersistence.layerMemory, SecureRandom.layerWebCrypto)),
  );

const computer = Effect.gen(function* () {
  const local = yield* localSync(true);
  const layer = toolsOver(
    Layer.mergeAll(local.sync, cloudSide(null, "/nonexistent/fwai-snapshots", [])),
  );
  return { ...local, layer };
});

/** Waits until sync runs on the computer: it reports its folders once the runtime is up. */
const started = (folders: Queue.Queue<ReadonlyArray<FwaiLocalSyncedFolder>>) =>
  Queue.take(folders).pipe(Effect.asVoid);

const status = (bindingId?: string) =>
  call("fwai_code_sync_status", bindingId === undefined ? {} : { bindingId });
const computerStatus = (bindingId?: string) => Effect.map(status(bindingId), asComputer);

const manage = (args: Record<string, unknown>) =>
  Effect.map(call("fwai_code_sync_manage", args), (answer) => asFolder(answer).folder);

const SOURCE_NAMES = ["fwai_sync_manage", "fwai_sync_snapshots", "fwai_sync_status"];
const AGENT_NAMES = ["fwai_code_sync_manage", "fwai_code_sync_snapshots", "fwai_code_sync_status"];

it.effect("the tools are fwai_ in source and fwai_code_ to agents", () =>
  Effect.gen(function* () {
    const names = Object.keys(FwaiSyncToolkit.tools).toSorted();
    expect(names).toEqual(SOURCE_NAMES);
    for (const name of names) expect(FWAI_MCP_TOOLS.has(name), name).toBe(true);
    expect(names.map(agentMcpToolName)).toEqual(AGENT_NAMES);
    const harness = yield* computer;
    const registered = yield* Effect.map(McpServer.McpServer, (mcp) =>
      mcp.tools.map(({ tool }) => tool.name).toSorted(),
    ).pipe(Effect.provide(harness.layer));
    expect(registered).toEqual(AGENT_NAMES);
  }),
);

it.effect("a computer's folders are created, paused, resumed, limited, flushed and removed", () =>
  Effect.gen(function* () {
    const harness = yield* computer;
    yield* Effect.gen(function* () {
      yield* started(harness.folders);
      const created = yield* manage({
        action: "create",
        localPath: "/Users/me/app",
        remotePath: "/home/user/workspace/app",
        bytesPerSecond: 1000,
      });
      const bindingId = created.binding.id;
      expect(created.binding).toMatchObject({
        localPath: "/Users/me/app",
        remotePath: "/home/user/workspace/app",
        environmentId: ACCOUNT,
        uploadLimitBytesPerSecond: 1000,
        paused: false,
      });

      const listed = yield* computerStatus();
      expect(listed).toMatchObject({
        here: "computer",
        availability: { available: true },
        accountEnvironmentId: ACCOUNT,
      });
      expect(listed.folders.map((view) => view.binding.id)).toEqual([bindingId]);

      const paused = yield* manage({ action: "pause", bindingId });
      expect(paused.binding.paused).toBe(true);
      expect(paused.status.state).toBe("paused");
      expect((yield* computerStatus(bindingId)).folders[0]?.binding.paused).toBe(true);
      const resumed = yield* manage({ action: "resume", bindingId });
      expect(resumed.binding.paused).toBe(false);
      expect(resumed.status.state).not.toBe("paused");

      const limited = yield* manage({
        action: "set_upload_limit",
        bindingId,
        bytesPerSecond: 5000,
      });
      expect(limited.binding.uploadLimitBytesPerSecond).toBe(5000);
      const unlimited = yield* manage({
        action: "set_upload_limit",
        bindingId,
        bytesPerSecond: null,
      });
      expect(unlimited.binding.uploadLimitBytesPerSecond).toBeNull();

      const flushed = asFlush(yield* call("fwai_code_sync_manage", { action: "flush", bindingId }));
      expect(flushed.flush).toMatchObject({ bindingId, flushed: true });

      const removed = asRemoved(
        yield* call("fwai_code_sync_manage", { action: "remove", bindingId }),
      );
      expect(removed).toEqual({ removed: bindingId });
      expect((yield* computerStatus()).folders).toEqual([]);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("deletion protection is tuned and reset, and held deletions confirmed or discarded", () =>
  Effect.gen(function* () {
    const harness = yield* computer;
    yield* Effect.gen(function* () {
      yield* started(harness.folders);
      const { binding } = yield* manage({
        action: "create",
        localPath: "/Users/me/site",
        remotePath: "/home/user/workspace/site",
      });
      const bindingId = binding.id;
      const guard = { maxCount: 50, maxFraction: 0.1, minCount: 5 };
      const guarded = yield* manage({ action: "set_deletion_guard", bindingId, guard });
      expect(guarded.binding.deletionGuard).toEqual(guard);
      const reset = yield* manage({ action: "set_deletion_guard", bindingId, guard: null });
      expect(reset.binding.deletionGuard).toBeUndefined();

      const safety = harness.safeties.get(bindingId)!;
      for (const action of ["confirm_deletions", "discard_deletions"] as const) {
        safety.heldFor = {
          reason: "deletions",
          pending: { deletions: 40, total: 60, sample: ["a.txt"], since: "2026-12-20T00:00:00Z" },
        };
        safety.controls.pauseChanged();
        const held = (yield* computerStatus(bindingId)).folders[0]?.status;
        expect(held?.hold?.reason).toBe("deletions");
        expect(held?.state).toBe("paused");
        const after = yield* manage({ action, bindingId });
        expect(after.status.hold).toBeNull();
      }
      const { events } = yield* computerStatus(bindingId);
      expect(events.map((event) => event.type)).toEqual([
        "deletions-confirmed",
        "deletions-discarded",
      ]);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("a settled conflict's kept copy is restored and marked restored", () =>
  Effect.gen(function* () {
    const harness = yield* computer;
    yield* Effect.gen(function* () {
      yield* started(harness.folders);
      const { binding } = yield* manage({
        action: "create",
        localPath: "/Users/me/notes",
        remotePath: "/home/user/workspace/notes",
      });
      const bindingId = binding.id;
      harness.safeties.get(bindingId)!.controls.emitEvent({
        type: "conflict-resolved",
        path: "notes.md",
        savedAs: null,
        device: "laptop",
        winner: "cloud",
        copy: { side: "local", id: "copy-1" },
      });
      const [conflict] = (yield* computerStatus(bindingId)).events;
      expect(conflict).toMatchObject({ type: "conflict-resolved", path: "notes.md" });
      expect(conflict && "restoredAt" in conflict).toBe(false);

      const restored = yield* manage({
        action: "restore_conflict_copy",
        bindingId,
        eventId: conflict!.id,
      });
      expect(restored.binding.id).toBe(bindingId);
      expect(harness.restored).toEqual(["copy-1"]);
      const [after] = (yield* computerStatus(bindingId)).events;
      expect(after).toMatchObject({ type: "conflict-resolved", restoredAt: expect.any(String) });
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("an action missing what it needs says which argument and changes nothing", () =>
  Effect.gen(function* () {
    const harness = yield* computer;
    yield* Effect.gen(function* () {
      yield* started(harness.folders);
      const answer = yield* call("fwai_code_sync_manage", {
        action: "create",
        localPath: "/Users/me/app",
      });
      expect(answer.isError).toBe(true);
      expect(answer.text).toContain("remotePath");
      expect((yield* computerStatus()).folders).toEqual([]);
    }).pipe(Effect.provide(harness.layer));
  }),
);

// A cloud environment: the real barrier, notification center and history over SQLite and a folder.

const cloud = Effect.gen(function* () {
  const base = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-sync-tools-"));
  const workspace = NodePath.join(base, "workspace");
  const app = NodePath.join(workspace, "app");
  NodeFS.mkdirSync(app, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(app, "a.txt"), "first");
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => NodeFS.rmSync(base, { recursive: true, force: true })),
  );
  const local = yield* localSync(false);
  const services = Layer.mergeAll(
    local.sync,
    cloudSide(workspace, NodePath.join(base, "data", "fwai-snapshots"), [app]),
  );
  const layer = toolsOver(services).pipe(
    Layer.provideMerge(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({ [FwaiSyncSnapshots.FWAI_SYNC_WORKSPACE_ROOT_ENV]: workspace }),
      ),
    ),
  );
  return { layer, app };
});

const laptop = { sessionId: AuthSessionId.make("session-laptop") };
const BINDING = "bindingcloud";

/** A computer on the current fwai: its real sync over a fake Mutagen, serving this cloud's channel. */
const connectComputer = Effect.gen(function* () {
  const side = yield* localSync(true);
  // Fresh: built inside the cloud's layers, it would otherwise get the cloud's own FwaiLocalSync.
  const sync = Context.get(yield* Layer.build(Layer.fresh(side.sync)), FwaiLocalSync.FwaiLocalSync);
  yield* started(side.folders);
  const hub = yield* FwaiSyncManageHub.FwaiSyncManageHub;
  const ready = yield* Deferred.make<void>();
  yield* serveCloudCommands(
    sync,
    {
      environmentId: ACCOUNT,
      serve: (input) =>
        hub.serve(laptop, input).pipe(Stream.tap(() => Deferred.succeed(ready, undefined))),
      answer: (answer) => hub.answer(laptop, answer),
    },
    { deviceId: DEVICE, name: "laptop" },
  ).pipe(Effect.forkScoped);
  yield* Deferred.await(ready);
  return { ...side, sync };
});

const cloudStatus = (bindingId?: string) => Effect.map(status(bindingId), asCloud);
const liveFolder = (bindingId: string) =>
  Effect.map(cloudStatus(bindingId), (listed) => listed.live[0]?.folders[0]);

it.effect("in the cloud: a computer's folders are driven down its own channel", () =>
  Effect.gen(function* () {
    const harness = yield* cloud;
    yield* Effect.gen(function* () {
      const computer = yield* connectComputer;
      const created = yield* manage({
        action: "create",
        localPath: "/Users/me/app",
        remotePath: harness.app,
      });
      const bindingId = created.binding.id;
      expect(created.binding).toMatchObject({ environmentId: ACCOUNT, remotePath: harness.app });
      const listed = yield* cloudStatus();
      expect(listed.live).toEqual([
        expect.objectContaining({ deviceId: DEVICE, name: "laptop", events: [] }),
      ]);
      expect(listed.live[0]?.folders.map((view) => view.binding.id)).toEqual([bindingId]);

      // What the cloud kept no record of before: a paused folder, and a problem on the computer.
      const paused = yield* manage({ action: "pause", bindingId });
      expect(paused.binding.paused).toBe(true);
      expect((yield* liveFolder(bindingId))?.status.state).toBe("paused");
      const resumed = yield* manage({ action: "resume", bindingId });
      expect(resumed.binding.paused).toBe(false);
      expect((yield* liveFolder(bindingId))?.status.state).not.toBe("paused");
      const safety = computer.safeties.get(bindingId)!;
      safety.controls.emitEvent({
        type: "problem",
        side: "cloud",
        path: "README.md",
        kind: "case-conflict",
        message: "README.md and readme.md differ only in case.",
      });
      expect((yield* cloudStatus(bindingId)).live[0]?.events).toEqual([
        expect.objectContaining({ type: "problem", path: "README.md" }),
      ]);

      const limited = yield* manage({
        action: "set_upload_limit",
        bindingId,
        bytesPerSecond: 5000,
      });
      expect(limited.binding.uploadLimitBytesPerSecond).toBe(5000);
      const unlimited = yield* manage({
        action: "set_upload_limit",
        bindingId,
        bytesPerSecond: null,
      });
      expect(unlimited.binding.uploadLimitBytesPerSecond).toBeNull();

      const guard = { maxCount: 50, maxFraction: 0.1, minCount: 5 };
      const guarded = yield* manage({ action: "set_deletion_guard", bindingId, guard });
      expect(guarded.binding.deletionGuard).toEqual(guard);
      const reset = yield* manage({ action: "set_deletion_guard", bindingId, guard: null });
      expect(reset.binding.deletionGuard).toBeUndefined();

      for (const action of ["confirm_deletions", "discard_deletions"] as const) {
        safety.heldFor = {
          reason: "deletions",
          pending: { deletions: 40, total: 60, sample: ["a.txt"], since: "2026-12-20T00:00:00Z" },
        };
        safety.controls.pauseChanged();
        expect((yield* liveFolder(bindingId))?.status.hold?.reason).toBe("deletions");
        const after = yield* manage({ action, bindingId });
        expect(after.status.hold).toBeNull();
      }

      safety.controls.emitEvent({
        type: "conflict-resolved",
        path: "notes.md",
        savedAs: null,
        device: "laptop",
        winner: "cloud",
        copy: { side: "local", id: "copy-1" },
      });
      const conflict = (yield* cloudStatus(bindingId)).live[0]?.events.find(
        (event) => event.type === "conflict-resolved",
      );
      yield* manage({ action: "restore_conflict_copy", bindingId, eventId: conflict!.id });
      expect(computer.restored).toEqual(["copy-1"]);

      const flushed = asFlush(yield* call("fwai_code_sync_manage", { action: "flush", bindingId }));
      expect(flushed.flush).toMatchObject({ bindingId, flushed: true });

      const removed = asRemoved(
        yield* call("fwai_code_sync_manage", { action: "remove", bindingId }),
      );
      expect(removed).toEqual({ removed: bindingId });
      expect((yield* cloudStatus()).live[0]?.folders).toEqual([]);
      expect((yield* computer.sync.snapshot).bindings).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(harness.layer));
  }).pipe(Effect.scoped),
);

it.effect(
  "a computer does only its folders with the cloud environment asking, and only for it",
  () =>
    Effect.gen(function* () {
      const harness = yield* computer;
      yield* Effect.gen(function* () {
        yield* started(harness.folders);
        const sync = yield* FwaiLocalSync.FwaiLocalSync;
        const other = yield* sync.command({
          type: "create",
          input: {
            localPath: "/Users/me/elsewhere",
            remotePath: "/home/user/workspace/elsewhere",
            environmentId: EnvironmentId.make("env-other"),
          },
        });
        const otherId = other.type === "binding" ? other.view.binding.id : "";
        const refused = yield* Effect.flip(
          runCloudCommand(sync, ACCOUNT, { type: "pause", bindingId: otherId }),
        );
        expect(refused.message).toContain("does not sync with this cloud environment");
        const listed = yield* runCloudCommand(sync, ACCOUNT, { type: "list" });
        expect(listed.type === "snapshot" && listed.snapshot.bindings).toEqual([]);

        const created = yield* runCloudCommand(sync, ACCOUNT, {
          type: "create",
          input: {
            localPath: "/Users/me/app",
            remotePath: "/home/user/workspace/app",
            environmentId: EnvironmentId.make("env-other"),
          },
        });
        expect(created.type === "binding" && created.view.binding.environmentId).toBe(ACCOUNT);

        const unknown = yield* Effect.flip(runCloudCommand(sync, ACCOUNT, { type: "teleport" }));
        expect(unknown.message).toContain("Update fwai on this computer");
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("in the cloud: create picks the computer, or asks which one", () =>
  Effect.gen(function* () {
    const harness = yield* cloud;
    yield* Effect.gen(function* () {
      const none = yield* call("fwai_code_sync_manage", {
        action: "create",
        localPath: "/Users/me/app",
        remotePath: harness.app,
      });
      expect(none.isError).toBe(true);
      expect(none.text).toContain("No computer is connected");

      yield* connectComputer;
      // A second computer that is connected but never asked anything here.
      const hub = yield* FwaiSyncManageHub.FwaiSyncManageHub;
      const desktop = FwaiLocalDeviceId.make("5c1d8e2a-3b4f-4a6e-9d7c-0e1f2a3b4c5d");
      const registered = yield* Deferred.make<void>();
      yield* hub
        .serve(
          { sessionId: AuthSessionId.make("session-desktop") },
          {
            device: { deviceId: desktop, name: "desktop" },
          },
        )
        .pipe(
          Stream.runForEach(() => Deferred.succeed(registered, undefined)),
          Effect.forkScoped,
        );
      yield* Deferred.await(registered);

      const which = yield* call("fwai_code_sync_manage", {
        action: "create",
        localPath: "/Users/me/app",
        remotePath: harness.app,
      });
      expect(which.isError).toBe(true);
      expect(which.text).toContain("pass deviceId");
      expect(which.text).toContain(`laptop (${DEVICE})`);
      expect(which.text).toContain(`desktop (${desktop})`);

      const onLaptop = yield* manage({
        action: "create",
        localPath: "/Users/me/app",
        remotePath: harness.app,
        deviceId: DEVICE,
      });
      expect(onLaptop.binding.remotePath).toBe(harness.app);
    }).pipe(Effect.scoped, Effect.provide(harness.layer));
  }).pipe(Effect.scoped),
);

it.effect("in the cloud: a computer that drops mid-request is reported offline at once", () =>
  Effect.gen(function* () {
    const harness = yield* cloud;
    yield* Effect.gen(function* () {
      const side = yield* localSync(true);
      const sync = Context.get(
        yield* Layer.build(Layer.fresh(side.sync)),
        FwaiLocalSync.FwaiLocalSync,
      );
      yield* started(side.folders);
      const created = yield* sync.command({
        type: "create",
        input: { localPath: "/Users/me/app", remotePath: harness.app, environmentId: ACCOUNT },
      });
      const bindingId = created.type === "binding" ? created.view.binding.id : "";
      const hub = yield* FwaiSyncManageHub.FwaiSyncManageHub;
      const ready = yield* Deferred.make<void>();
      // Answers reads, and goes away (its stream ends) when asked to pause.
      yield* hub.serve(laptop, { device: { deviceId: DEVICE, name: "laptop" } }).pipe(
        Stream.runForEach((message) => {
          if (message.type === "ready") return Deferred.succeed(ready, undefined);
          const command = message.command as { readonly type: string };
          if (command.type === "pause") return Effect.interrupt;
          return runCloudCommand(sync, ACCOUNT, message.command).pipe(
            Effect.flatMap((result) =>
              hub.answer(laptop, { requestId: message.requestId, result }),
            ),
          );
        }),
        Effect.forkScoped,
      );
      yield* Deferred.await(ready);
      // The test clock never reaches the two-minute timeout: only the drop can end this call.
      const dropped = yield* call("fwai_code_sync_manage", { action: "pause", bindingId });
      expect(dropped.isError).toBe(true);
      expect(dropped.text).toContain("laptop went offline before it answered");
      expect(yield* hub.computers).toEqual([]);
      expect((yield* sync.snapshot).bindings[0]?.binding.paused).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(harness.layer));
  }).pipe(Effect.scoped),
);

/** A computer on an older fwai: serves the folder's flushes and its notification channel only. */
const connectOlderLaptop = (app: string) =>
  Effect.gen(function* () {
    const barrier = yield* FwaiSyncBarrier.FwaiSyncBarrier;
    const center = yield* FwaiNotificationCenter.FwaiNotificationCenter;
    const serve: FwaiSyncServeInput = {
      deviceId: DEVICE,
      bindings: [{ bindingId: BINDING, remotePath: app, ignores: [] }],
    };
    const flushes = yield* barrier.connect(laptop, serve);
    yield* flushes.pipe(
      Stream.runForEach((request) =>
        barrier.reportFlush(laptop, {
          requestId: request.requestId,
          flushed: true,
          conflicts: [],
          problems: [],
          error: null,
        }),
      ),
      Effect.forkScoped,
    );
    const acted = yield* Queue.unbounded<FwaiNotificationServerMessage>();
    const messages = yield* Queue.unbounded<FwaiNotificationServerMessage>();
    yield* center.serve(laptop, { device: { deviceId: DEVICE, name: "laptop" } }).pipe(
      Stream.runForEach((message) => Queue.offer(messages, message)),
      Effect.forkScoped,
    );
    expect((yield* Queue.take(messages)).type).toBe("ready");
    // The laptop does what it is asked and says so.
    yield* Queue.take(messages).pipe(
      Effect.tap((message) => Queue.offer(acted, message)),
      Effect.flatMap((message) =>
        message.type === "act"
          ? center.answer(laptop, { requestId: message.requestId, error: null })
          : Effect.void,
      ),
      Effect.forever,
      Effect.forkScoped,
    );
    const heldItem = {
      id: `sync-hold:${BINDING}:2026-12-20T00:00:00Z`,
      kind: "action" as const,
      at: "2026-12-20T00:00:00.000Z",
      subject: {
        type: "sync-deletions-held" as const,
        bindingId: BINDING,
        folder: "app",
        deletions: 40,
        total: 60,
      },
    };
    const report = (held: boolean) =>
      center.report(laptop, { syncing: true, actions: held ? [heldItem] : [], info: [] });
    return { acted, report };
  });

it.effect("in the cloud: a computer on an older fwai still gets flushes and held deletions", () =>
  Effect.gen(function* () {
    const harness = yield* cloud;
    yield* Effect.gen(function* () {
      const laptopSide = yield* connectOlderLaptop(harness.app);
      yield* laptopSide.report(true);

      const listed = asCloud(yield* status());
      expect(listed.here).toBe("cloud");
      expect(listed.live).toEqual([]);
      expect(listed.folders).toEqual([
        expect.objectContaining({ bindingId: BINDING, deviceId: DEVICE, online: true }),
      ]);
      expect(listed.computers).toEqual([
        expect.objectContaining({ deviceId: DEVICE, name: "laptop", online: true }),
      ]);
      expect(listed.notices.map((notice) => notice.subject.type)).toEqual(["sync-deletions-held"]);

      const flushed = asFlushed(
        yield* call("fwai_code_sync_manage", { action: "flush", bindingId: BINDING }),
      );
      expect(flushed.flushed).toEqual([
        expect.objectContaining({ bindingId: BINDING, outcome: "flushed" }),
      ]);

      for (const [action, forwarded] of [
        ["confirm_deletions", "confirmDeletions"],
        ["discard_deletions", "discardDeletions"],
      ] as const) {
        yield* laptopSide.report(true);
        const done = asDoneOn(yield* call("fwai_code_sync_manage", { action, bindingId: BINDING }));
        expect(done).toEqual({ doneOn: "laptop" });
        expect(yield* Queue.take(laptopSide.acted)).toMatchObject({
          type: "act",
          action: forwarded,
          bindingId: BINDING,
        });
      }
      yield* laptopSide.report(false);
      const nothingHeld = yield* call("fwai_code_sync_manage", {
        action: "confirm_deletions",
        bindingId: BINDING,
      });
      expect(nothingHeld.isError).toBe(true);
      expect(nothingHeld.text).toContain("No deletions are held");

      const pause = yield* call("fwai_code_sync_manage", { action: "pause", bindingId: BINDING });
      expect(pause.isError).toBe(true);
      expect(pause.text).toContain("laptop runs an older fwai");
      expect(pause.text).toContain("Update fwai on that computer");
    }).pipe(Effect.scoped, Effect.provide(harness.layer));
  }).pipe(Effect.scoped),
);

it.effect("in the cloud: snapshots are taken, listed, read per file and restored", () =>
  Effect.gen(function* () {
    const harness = yield* cloud;
    yield* Effect.gen(function* () {
      const file = NodePath.join(harness.app, "a.txt");
      const snapshot = () =>
        Effect.map(
          call("fwai_code_sync_snapshots", { action: "create", root: harness.app }),
          (answer) => asSnapshot(answer).snapshot,
        );
      const first = yield* snapshot();
      expect(first).toMatchObject({ root: harness.app, reason: "manual" });
      NodeFS.writeFileSync(file, "second, longer");
      const second = yield* snapshot();
      expect(second.id).not.toBe(first.id);

      const listed = asSnapshots(
        yield* call("fwai_code_sync_snapshots", { action: "list", limit: 1 }),
      );
      expect(listed.snapshots.map((entry) => entry.id)).toEqual([second.id]);
      expect(listed.more).toBe(true);

      const versions = asVersions(
        yield* call("fwai_code_sync_snapshots", {
          action: "file_versions",
          root: harness.app,
          path: "./a.txt",
        }),
      );
      expect(versions.versions.map((version) => version.size)).toEqual([
        "second, longer".length,
        "first".length,
      ]);

      // Paths that name nothing inside root change nothing and say how to restore it all.
      for (const paths of [[], ["."], ["./"], ["/"]]) {
        const refused = yield* call("fwai_code_sync_snapshots", {
          action: "restore",
          snapshotId: first.id,
          paths,
        });
        expect(refused.isError, JSON.stringify(paths)).toBe(true);
      }
      expect(
        (yield* call("fwai_code_sync_snapshots", {
          action: "restore",
          snapshotId: first.id,
          paths: [],
        })).text,
      ).toContain("Omit `paths` to restore the whole folder");
      for (const path of [".", "./", "/"]) {
        const refused = yield* call("fwai_code_sync_snapshots", {
          action: "file_versions",
          root: harness.app,
          path,
        });
        expect(refused.isError, path).toBe(true);
      }
      expect(NodeFS.readFileSync(file, "utf8")).toBe("second, longer");

      // Written as the history UI takes it, from root.
      const restored = asRestored(
        yield* call("fwai_code_sync_snapshots", {
          action: "restore",
          snapshotId: first.id,
          paths: ["/a.txt"],
        }),
      );
      expect(restored.restored.restoredFiles).toBe(1);
      expect(NodeFS.readFileSync(file, "utf8")).toBe("first");
      // The whole folder comes back as `second` had it, without files made since.
      NodeFS.writeFileSync(NodePath.join(harness.app, "new.txt"), "new");
      const whole = asRestored(
        yield* call("fwai_code_sync_snapshots", { action: "restore", snapshotId: second.id }),
      );
      expect(whole.restored).toMatchObject({ restoredFiles: 1, removedFiles: 1 });
      expect(NodeFS.readFileSync(file, "utf8")).toBe("second, longer");
      expect(NodeFS.existsSync(NodePath.join(harness.app, "new.txt"))).toBe(false);
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.scoped),
);

it.effect("reads need a credential that controls threads", () =>
  Effect.gen(function* () {
    const harness = yield* cloud;
    yield* Effect.gen(function* () {
      for (const [name, args] of [
        ["fwai_code_sync_status", {}],
        ["fwai_code_sync_snapshots", { action: "list" }],
        ["fwai_code_sync_snapshots", { action: "file_versions", root: harness.app, path: "a.txt" }],
      ] as const) {
        const refused = yield* call(name, args, previewOnly);
        expect(refused.isError, name).toBe(true);
        expect(refused.text, name).toContain("cannot control threads");
        expect((yield* call(name, args)).isError, name).toBe(false);
      }
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.scoped),
);

it.effect("a colleague's run and a group chat run are refused every sync tool", () =>
  Effect.gen(function* () {
    const harness = yield* cloud;
    yield* Effect.gen(function* () {
      const calls = [
        ["fwai_code_sync_status", {}],
        ["fwai_code_sync_manage", { action: "flush", bindingId: BINDING }],
        ["fwai_code_sync_snapshots", { action: "create", root: harness.app }],
        ["fwai_code_sync_snapshots", { action: "list" }],
      ] as const;
      for (const [name, args] of calls) {
        const refused = yield* call(name, args, colleague);
        expect(refused.isError, name).toBe(true);
        expect(refused.text).toBe(COLLABORATOR_TOOL_REFUSAL);
        // The bot's owner cannot be asked here, so a group run's call never runs.
        const group = yield* call(name, args, groupChat);
        expect(group.isError, name).toBe(true);
        expect(group.text).toMatch(
          /needs your owner's approval|may not do that here|permission_denied/u,
        );
      }
      const listed = asSnapshots(yield* call("fwai_code_sync_snapshots", { action: "list" }));
      expect(listed.snapshots).toEqual([]);
      // Full access lets a group's AI do more unasked, never these.
      for (const name of SOURCE_NAMES) {
        expect(GroupChatGate.asksOwner(name, {}, groupChat), name).toBe(true);
      }
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.scoped),
);
