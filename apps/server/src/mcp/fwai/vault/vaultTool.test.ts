// fwai_vault from the tool call to the real VaultService and SecretRequests: entries, the kept
// previous value, sync membership and another account's use, each with its way back.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type OrchestrationV2ServerCommand,
  ProjectId,
  ProviderInstanceId,
  RuntimeRequestId,
  type RuntimeMode,
  ThreadId,
  TurnItemId,
  type VaultEntryId,
  type VaultSyncStatus,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { McpServer } from "effect/ai";

import * as FwaiMcpToolList from "../../../../testkit/fwai/FwaiMcpToolList.ts";
import * as ServerSecretStore from "../../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as VaultEntrySync from "../../../vault/sync/VaultEntrySync.ts";
import * as VaultSyncKeys from "../../../vault/sync/VaultSyncKeys.ts";
import * as VaultService from "../../../vault/VaultService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as VaultHandlers from "./handlers.ts";
import { VaultToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:vault-tool");
const otherEnvironment = EnvironmentId.make("environment:laptop");
const threadId = ThreadId.make("thread:vault-tool");
const sharedThreadId = ThreadId.make("thread:shared-with-bob");
const projectId = ProjectId.make("project:vault-tool");
const cardId = TurnItemId.make("turn-item:secret-request:card");
const approvalId = TurnItemId.make("turn-item:secret-request:approval");
const secondApprovalId = TurnItemId.make("turn-item:secret-request:approval-2");
const commandApprovalId = RuntimeRequestId.make("runtime-request:command");
const requestedAt = DateTime.makeUnsafe("2026-12-20T00:00:00.000Z");
const SECRET = "card-typed-secret-7731";

interface World {
  readonly dispatched: Array<OrchestrationV2ServerCommand>;
  /** The entry the pending approval card names, once the test has created it. */
  approvalEntry: { readonly id: VaultEntryId; readonly name: string } | undefined;
  readonly status: Map<string, string>;
}

const secretRequestItem = (world: World, id: TurnItemId) => ({
  id,
  threadId,
  runId: "run:mcp-test",
  nodeId: "node-root",
  type: "secret_request",
  label: "Staging password",
  reason: "Saved to the vault.",
  secretStatus: world.status.get(id) ?? "pending",
  startedAt: requestedAt,
  updatedAt: requestedAt,
  ...((id === approvalId || id === secondApprovalId) && world.approvalEntry !== undefined
    ? {
        vault: {
          entryId: world.approvalEntry.id,
          entryName: world.approvalEntry.name,
          requestedByAccountId: "user-bob",
        },
      }
    : {}),
});

// A fake of the thread reads and the card record the vault path makes.
const threadsLayer = (world: World, runtimeMode: RuntimeMode) =>
  Layer.succeed(ThreadManagementService.ThreadManagementService, {
    getThreadShell: (id) => Effect.succeed({ ...liveThreadShell(id, { runtimeMode }), projectId }),
    getThreadRecords: () =>
      Effect.succeed({
        thread: { projectId },
        runs: [{ id: "run:mcp-test", status: "running", actingAccountId: "user-bob" }],
        turnItems: [
          secretRequestItem(world, cardId),
          secretRequestItem(world, approvalId),
          secretRequestItem(world, secondApprovalId),
        ],
      } as never),
    dispatch: (command) =>
      Effect.sync(() => {
        world.dispatched.push(command);
        if (command.type === "secret_request.record") {
          world.status.set(command.turnItemId, command.secretStatus);
        }
        return {} as never;
      }),
    getShellSnapshot: () =>
      Effect.succeed({
        schemaVersion: 1,
        snapshotSequence: 0,
        threads:
          world.approvalEntry === undefined
            ? []
            : [
                {
                  ...liveThreadShell(sharedThreadId),
                  // A command approval holds the shell's one pending slot; the cards wait behind it.
                  pendingRuntimeRequest: {
                    id: commandApprovalId,
                    kind: "permission",
                    requestedByAccountId: "user-bob",
                    createdAt: requestedAt,
                    blocking: true,
                    userOnly: true,
                  },
                },
              ],
        archivedThreads: [],
      } as never),
    getTurnItem: ({ itemId }) =>
      Effect.succeed({ item: secretRequestItem(world, itemId) } as never),
  } satisfies Partial<
    ThreadManagementService.ThreadManagementService["Service"]
  > as unknown as ThreadManagementService.ThreadManagementService["Service"]);

/** Sync membership as VaultSyncKeys reports it, without a relay. */
const syncLayer = Layer.effect(
  VaultSyncKeys.VaultSyncKeys,
  Effect.gen(function* () {
    const state = yield* Ref.make<VaultSyncStatus>({
      state: "off",
      environments: [],
      pendingUploads: 0,
    });
    const set = (next: (current: VaultSyncStatus) => VaultSyncStatus) =>
      Ref.updateAndGet(state, next);
    const enrolled = (id: EnvironmentId, isThis: boolean) => ({
      environmentId: id,
      isThis,
      hasKey: true,
      enrolledAt: "2026-12-20T00:00:00.000Z",
    });
    return VaultSyncKeys.VaultSyncKeys.of({
      status: () => Ref.get(state),
      join: () =>
        set(() => ({
          state: "on",
          environments: [enrolled(environmentId, true), enrolled(otherEnvironment, false)],
          pendingUploads: 0,
        })),
      leave: () =>
        set((current) => ({
          ...current,
          state: "off",
          environments: current.environments.filter((entry) => !entry.isThis),
        })),
      turnOff: () => set(() => ({ state: "off", environments: [], pendingUploads: 0 })),
      rotate: () =>
        set((current) => ({
          ...current,
          environments: current.environments.map((entry) => ({
            ...entry,
            enrolledAt: "2026-12-21T00:00:00.000Z",
          })),
        })),
      revoke: (id: string) =>
        set((current) => ({
          ...current,
          environments: current.environments.filter((entry) => entry.environmentId !== id),
        })),
    } as unknown as VaultSyncKeys.VaultSyncKeys["Service"]);
  }),
);

const entrySyncLayer = Layer.effect(
  VaultEntrySync.VaultEntrySync,
  Effect.map(VaultService.VaultService, (vault) =>
    VaultEntrySync.VaultEntrySync.of({
      uploadState: () => Effect.succeed({ pendingUploads: 2 }),
      usePreviousVersion: (id: VaultEntryId) => vault.usePrevious(id),
    } as unknown as VaultEntrySync.VaultEntrySync["Service"]),
  ),
);

const layerFor = (world: World, runtimeMode: RuntimeMode = "full-access") => {
  const foundation = Layer.mergeAll(
    threadsLayer(world, runtimeMode),
    SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) }),
  ).pipe(
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(
      Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "t3-vault-tool-" })),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const vault = VaultService.layer.pipe(Layer.provideMerge(foundation));
  const services = Layer.mergeAll(
    SecretRequests.layer,
    syncLayer,
    entrySyncLayer,
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId,
      requestNamespace: "provider:vault-tool",
      thread: {
        threadId,
        providerSessionId: "provider:vault-tool",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(["orchestration" as const]),
      issuedAt: 0,
    }),
  ).pipe(Layer.provideMerge(vault));
  return McpToolAccess.HandlersLayer.layer(VaultHandlers.layer).pipe(Layer.provideMerge(services));
};

const newWorld = (): World => ({ dispatched: [], approvalEntry: undefined, status: new Map() });

const callVault = (params: Record<string, unknown>) =>
  Effect.gen(function* () {
    const toolkit = yield* VaultToolkit;
    const results = yield* toolkit
      .handle("fwai_vault", params as never)
      .pipe(Stream.unwrap, Stream.runCollect);
    const result = results.at(-1)?.result as Record<string, unknown> | undefined;
    expect(JSON.stringify(result)).not.toContain(SECRET);
    return result ?? {};
  });

const entryOf = (result: Record<string, unknown>) =>
  result.entry as { readonly id: VaultEntryId; readonly [key: string]: unknown };

it.effect("creates from a request_secret ref, edits, restores and deletes an entry", () => {
  const world = newWorld();
  return Effect.gen(function* () {
    const vault = yield* VaultService.VaultService;
    const secretRequests = yield* SecretRequests.SecretRequests;
    yield* secretRequests.answer({
      threadId,
      turnItemId: cardId,
      answer: { type: "save", secret: SECRET },
    });
    const ref = Option.getOrThrow(yield* secretRequests.savedRef({ threadId, turnItemId: cardId }));

    yield* vault.create({
      name: "Staging DB",
      kind: "password",
      domains: [],
      scope: "global",
      value: "taken",
    });
    // A name in use is refused before the ref is spent, so the retry below still has the value.
    expect(
      yield* callVault({
        action: "create",
        entry: { name: "Staging DB", kind: "password", value: { secretRef: ref } },
      }),
    ).toMatchObject({ code: "invalid_request" });
    const taken = (yield* vault.list()).entries[0]!.id;
    yield* vault.delete(taken);

    const created = entryOf(
      yield* callVault({
        action: "create",
        entry: {
          name: "Staging DB",
          kind: "password",
          username: "qa-admin",
          domains: ["staging.acme.test"],
          value: { secretRef: ref },
        },
      }),
    );
    expect(created).toMatchObject({ name: "Staging DB", scope: "global", version: 1 });
    expect(yield* vault.readValue(created.id)).toBe(SECRET);
    // The ref was spent on the entry.
    const reused = yield* callVault({
      action: "create",
      entry: { name: "Again", kind: "password", value: { secretRef: ref } },
    });
    expect(reused).toMatchObject({ code: "invalid_request" });

    const listed = yield* callVault({ action: "list" });
    expect(listed).toMatchObject({ entries: [{ id: created.id, name: "Staging DB" }] });

    const updated = entryOf(
      yield* callVault({
        action: "update",
        id: created.id,
        entry: { username: null, scope: { projects: [projectId] }, value: { value: "rotated-2" } },
      }),
    );
    expect(updated.username).toBeUndefined();
    expect(updated.scope).toEqual({ projects: [projectId] });
    expect(yield* vault.readValue(created.id)).toBe("rotated-2");

    // Another environment's newer edit replaces the value; the list shows the kept one.
    const replace = (version: number) =>
      vault.applyRemote(
        created.id,
        {
          name: "Staging DB",
          kind: "password",
          domains: [],
          value: "from-laptop",
          createdAt: "2026-12-20T00:00:00.000Z",
          updatedAt: "2026-12-20T01:00:00.000Z",
        },
        { keepPrevious: true, expectedVersion: version },
      );
    yield* callVault({ action: "update", id: created.id, entry: { scope: "global" } });
    expect(yield* replace((yield* vault.get(created.id)).version)).toBe(true);
    expect(yield* callVault({ action: "list" })).toMatchObject({
      entries: [{ id: created.id, previous: { reason: "newer_edit" } }],
    });
    const restored = entryOf(yield* callVault({ action: "restore_previous", id: created.id }));
    expect(yield* vault.readValue(restored.id)).toBe("rotated-2");

    expect(yield* callVault({ action: "delete", id: restored.id })).toEqual({
      deleted: restored.id,
    });
    expect(yield* callVault({ action: "list" })).toEqual({ entries: [], unreadable: 0 });
    expect(yield* callVault({ action: "delete", id: restored.id })).toMatchObject({
      code: "invalid_request",
    });
  }).pipe(Effect.provide(layerFor(world)));
});

it.effect("a value another environment deleted keeps neither its name nor a ref for update", () => {
  const world = newWorld();
  return Effect.gen(function* () {
    const vault = yield* VaultService.VaultService;
    const secretRequests = yield* SecretRequests.SecretRequests;
    yield* secretRequests.answer({
      threadId,
      turnItemId: cardId,
      answer: { type: "save", secret: SECRET },
    });
    const ref = Option.getOrThrow(yield* secretRequests.savedRef({ threadId, turnItemId: cardId }));
    const gone = yield* vault.create({
      name: "Staging DB",
      kind: "password",
      domains: [],
      scope: "global",
      value: "old",
    });
    expect(
      yield* vault.applyRemoteDelete(gone.id, { keepPrevious: true, expectedVersion: 1 }),
    ).toBe(true);
    expect(yield* callVault({ action: "list" })).toMatchObject({
      entries: [{ id: gone.id, name: "Staging DB", previous: { reason: "deleted" } }],
    });

    // Only the kept previous value is left, so update is refused before the ref is spent.
    expect(
      yield* callVault({ action: "update", id: gone.id, entry: { value: { secretRef: ref } } }),
    ).toMatchObject({ code: "invalid_request" });
    // Settings takes the name again, and so does the tool, with the same ref.
    const created = entryOf(
      yield* callVault({
        action: "create",
        entry: { name: "Staging DB", kind: "password", value: { secretRef: ref } },
      }),
    );
    expect(created.id).not.toBe(gone.id);
    expect(yield* vault.readValue(created.id)).toBe(SECRET);
  }).pipe(Effect.provide(layerFor(world)));
});

it.effect("joins, rotates, revokes, leaves and turns off vault sync", () => {
  const world = newWorld();
  return Effect.gen(function* () {
    expect(yield* callVault({ action: "sync_status" })).toEqual({
      sync: { state: "off", environments: [], pendingUploads: 2 },
    });
    const joined = yield* callVault({ action: "sync_join" });
    expect(joined).toMatchObject({ sync: { state: "on", pendingUploads: 2 } });
    expect((joined.sync as VaultSyncStatus).environments).toHaveLength(2);

    const rotated = yield* callVault({ action: "sync_rotate" });
    expect((rotated.sync as VaultSyncStatus).environments[0]?.enrolledAt).toBe(
      "2026-12-21T00:00:00.000Z",
    );
    expect(yield* callVault({ action: "sync_revoke" })).toMatchObject({
      code: "invalid_request",
    });
    const revoked = yield* callVault({
      action: "sync_revoke",
      syncEnvironmentId: otherEnvironment,
    });
    expect((revoked.sync as VaultSyncStatus).environments.map((entry) => entry.isThis)).toEqual([
      true,
    ]);

    expect(yield* callVault({ action: "sync_leave" })).toMatchObject({
      sync: { state: "off", environments: [] },
    });
    yield* callVault({ action: "sync_join" });
    expect(yield* callVault({ action: "sync_turn_off" })).toMatchObject({
      sync: { state: "off", environments: [] },
    });
  }).pipe(Effect.provide(layerFor(world)));
});

it.effect(
  "lists every pending use of another account, behind other requests, and answers it",
  () => {
    const world = newWorld();
    return Effect.gen(function* () {
      expect(yield* callVault({ action: "approvals" })).toEqual({ approvals: [] });
      const created = entryOf(
        yield* callVault({
          action: "create",
          entry: { name: "GitHub", kind: "token", value: { value: SECRET } },
        }),
      );
      world.approvalEntry = { id: created.id, name: "GitHub" };

      const pending = (requestId: TurnItemId) => ({
        threadId: sharedThreadId,
        requestId,
        entryId: created.id,
        entryName: "GitHub",
        requestedByAccountId: "user-bob",
        requestedAt: "2026-12-20T00:00:00.000Z",
      });
      expect(yield* callVault({ action: "approvals" })).toEqual({
        approvals: [pending(approvalId), pending(secondApprovalId)],
      });
      expect(
        yield* callVault({
          action: "answer_approval",
          threadId: sharedThreadId,
          requestId: approvalId,
          decision: "deny",
        }),
      ).toEqual({ answered: "deny" });
      expect(world.dispatched.at(-1)).toMatchObject({ secretStatus: "declined" });
      // That card is answered; the other still waits.
      expect(yield* callVault({ action: "approvals" })).toEqual({
        approvals: [pending(secondApprovalId)],
      });

      world.status.delete(approvalId);
      expect(
        yield* callVault({
          action: "answer_approval",
          threadId: sharedThreadId,
          requestId: approvalId,
          decision: "allow",
        }),
      ).toEqual({ answered: "allow" });
      expect(world.dispatched.at(-1)).toMatchObject({ secretStatus: "saved" });
      const vault = yield* VaultService.VaultService;
      expect((yield* vault.get(created.id)).lastUse?.accountId).toBe("user-bob");
    }).pipe(Effect.provide(layerFor(world)));
  },
);

it.effect("reads from any thread, but changes only from a full-access caller", () => {
  const world = newWorld();
  return Effect.gen(function* () {
    expect(yield* callVault({ action: "list" })).toEqual({ entries: [], unreadable: 0 });
    const refused = yield* callVault({
      action: "create",
      entry: { name: "GitHub", kind: "token", value: { value: SECRET } },
    });
    expect(refused).toMatchObject({ code: "capability_denied" });
    expect(yield* callVault({ action: "sync_join" })).toMatchObject({
      code: "capability_denied",
    });
  }).pipe(Effect.provide(layerFor(world, "approval-required")));
});

it.effect("is fwai_vault in source and fwai_code_vault to agents", () =>
  Effect.gen(function* () {
    expect(Object.keys(VaultToolkit.tools)).toEqual(["fwai_vault"]);
    const names = (yield* McpServer.McpServer).tools.map(({ tool }) => tool.name);
    expect(names).toContain("fwai_code_vault");
    expect(names).not.toContain("fwai_vault");
  }).pipe(Effect.provide(FwaiMcpToolList.layerRegisteredTools)),
);
