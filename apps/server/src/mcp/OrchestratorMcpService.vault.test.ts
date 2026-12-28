import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import { GroupOwnerApproved } from "./fwai/callerRun.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  NodeId,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type TurnItemId,
  type VaultCreateInput,
} from "@t3tools/contracts";
import { SECRET_REQUEST_UNSAVED_NOTE } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as PersonalAgentService from "../personalAgent/PersonalAgentService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VaultService from "../vault/VaultService.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import { makeThreadEventLog } from "./fwai/threadEventLog.testkit.ts";

const projectA = ProjectId.make("project-a");
const projectB = ProjectId.make("project-b");
const threadId = ThreadId.make("thread-vault-caller");
const instanceId = ProviderInstanceId.make("codex");
const runId = RunId.make("run-vault");
const VALUE = "hunter2-vault-value";

const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment-vault"),
  requestNamespace: "provider-session-vault",
  thread: { threadId, providerSessionId: "provider-session-vault", providerInstanceId: instanceId },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const password = (overrides: Partial<VaultCreateInput> = {}): VaultCreateInput => ({
  name: "Acme login",
  kind: "password",
  username: "octocat",
  domains: ["acme.example"],
  scope: "global",
  value: VALUE,
  ...overrides,
});

type SecretItem = Extract<OrchestrationV2TurnItem, { readonly type: "secret_request" }>;

/**
 * Real vault and secret refs over an in-memory store; the thread is a fake that applies
 * `secret_request.record` as the orchestrator does (the first non-pending status sticks) and
 * emits its events.
 */
const makeHarness = Effect.fnUntraced(function* (options: {
  readonly projectId: ProjectId;
  readonly actingAccountId?: string;
  readonly directory?: string;
  /** The thread's browser tabs, oldest first. */
  readonly pages?: ReadonlyArray<string>;
}) {
  const stored = new Map<string, Uint8Array>();
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const items = new Map<string, SecretItem>();
  const logs: Array<string> = [];
  const pendingRecorded = yield* Queue.unbounded<TurnItemId>();
  const events = yield* makeThreadEventLog();
  const run = {
    id: runId,
    ordinal: 1,
    status: "running" as string,
    rootNodeId: NodeId.make("node-root"),
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "gpt-5.4" },
    ...(options.actingAccountId === undefined ? {} : { actingAccountId: options.actingAccountId }),
  };
  const projection = () => ({
    thread: { id: threadId, projectId: options.projectId, providerInstanceId: instanceId },
    runs: [run],
    turnItems: Array.from(items.values()),
    messages: [],
    runtimeRequests: [],
    subagents: [],
    contextTransfers: [],
    providerTurns: [],
  });

  const layerStore = Layer.succeed(
    ServerSecretStore.ServerSecretStore,
    ServerSecretStore.ServerSecretStore.of({
      ...(options.directory === undefined ? {} : { directory: options.directory }),
      get: (name) => Effect.sync(() => Option.fromNullishOr(stored.get(name))),
      set: (name, value) => Effect.sync(() => void stored.set(name, value)),
      // Like the real store, create never replaces what is there.
      create: (name, value) =>
        Effect.sync(() => {
          if (!stored.has(name)) stored.set(name, value);
        }),
      listNames: (prefix) =>
        Effect.sync(() => Array.from(stored.keys()).filter((name) => name.startsWith(prefix))),
      getOrCreateRandom: (name, bytes) =>
        Effect.sync(() => {
          const value = stored.get(name) ?? new Uint8Array(bytes).fill(7);
          stored.set(name, value);
          return value;
        }),
      remove: (name) => Effect.sync(() => void stored.delete(name)),
    }),
  );
  const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
    ...events.threads,
    getThreadRecords: () => Effect.sync(() => projection() as never),
    dispatch: (command) =>
      Effect.gen(function* () {
        dispatched.push(command);
        if (command.type !== "secret_request.record") return {} as never;
        const existing = items.get(command.turnItemId);
        if (existing === undefined || existing.secretStatus === "pending") {
          if (existing === undefined || command.secretStatus !== "pending") {
            const { type: _type, commandId: _commandId, ...fields } = command;
            items.set(command.turnItemId, {
              ...fields,
              id: command.turnItemId,
              type: "secret_request",
              status: command.secretStatus === "pending" ? "waiting" : "completed",
            } as unknown as SecretItem);
            yield* events.turnItemUpdated(items.get(command.turnItemId)!);
          }
        }
        if (command.secretStatus === "pending")
          yield* Queue.offer(pendingRecorded, command.turnItemId);
        return {} as never;
      }),
  });
  const layerVault = VaultService.layer.pipe(
    Layer.provide(Layer.merge(layerStore, NodeCrypto.layer)),
  );
  const layerSecrets = SecretRequests.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerStore,
        layerThreads,
        layerVault,
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(SecretResolver.SecretResolver)({}),
      ),
    ),
  );
  const pages = { urls: options.pages ?? [] };
  const layerPreviews = Layer.mock(PreviewManager.PreviewManager)({
    list: () =>
      Effect.sync(() => ({
        sessions: pages.urls.map((url) => ({ navStatus: { _tag: "Success", url, title: "" } })),
        serverEpoch: "epoch",
        revision: 1,
      })) as never,
  });
  const layer = OrchestratorMcpService.layer.pipe(
    Layer.provide(layerPreviews),
    Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
    Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
    Layer.provideMerge(Layer.mergeAll(layerVault, layerSecrets)),
    Layer.provide(
      Layer.mergeAll(
        layerThreads,
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        NodeCrypto.layer,
      ),
    ),
    Layer.provideMerge(
      Logger.layer([Logger.make(({ message }) => void logs.push(JSON.stringify(message)))], {
        mergeWithExisting: false,
      }),
    ),
  );
  const context = yield* Layer.build(layer);
  return {
    context,
    stored,
    dispatched,
    items,
    pages,
    logs,
    pendingRecorded,
    endRun: (status: "completed") => {
      run.status = status;
      return events.runUpdated({ ...run, threadId } as never);
    },
  };
});

const withHarness = <A, E>(
  options: Parameters<typeof makeHarness>[0],
  body: (input: {
    readonly mcp: OrchestratorMcpService.OrchestratorMcpService["Service"];
    readonly vault: VaultService.VaultService["Service"];
    readonly secrets: SecretRequests.SecretRequests["Service"];
    readonly harness: Effect.Success<ReturnType<typeof makeHarness>>;
  }) => Effect.Effect<A, E>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const harness = yield* makeHarness(options);
      return yield* Effect.gen(function* () {
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const vault = yield* VaultService.VaultService;
        const secrets = yield* SecretRequests.SecretRequests;
        return yield* body({ mcp, vault, secrets, harness });
      }).pipe(Effect.provide(harness.context));
    }),
  );

/** Neither the value nor anything derived from it may appear in what fwai records or returns. */
const assertNoValue = (
  harness: Effect.Success<ReturnType<typeof makeHarness>>,
  ...results: ReadonlyArray<unknown>
) => {
  assert.notInclude(JSON.stringify(harness.dispatched), VALUE);
  assert.notInclude(JSON.stringify(Array.from(harness.items.values())), VALUE);
  assert.notInclude(harness.logs.join("\n"), VALUE);
  assert.notInclude(JSON.stringify(results), VALUE);
};

it.effect("lists another project's entries for the agent's own window only", () =>
  withHarness({ projectId: projectB }, ({ mcp, vault }) =>
    Effect.gen(function* () {
      yield* vault.create(password({ name: "Only A", scope: { projects: [projectA] } }));
      const named = mcp.listSecrets(scope, { projectId: projectA });
      const asWindow = (window: ThreadId | null) =>
        Effect.provideService(named, PersonalAgentService.PersonalAgentService, {
          currentWindow: Effect.succeed(window),
        } as PersonalAgentService.PersonalAgentService["Service"]);
      assert.deepEqual(
        (yield* asWindow(threadId)).entries.map((entry) => entry.name),
        ["Only A"],
      );
      assert.deepEqual((yield* mcp.listSecrets(scope)).entries, []);
      // Another thread, the window while the agent is off, and a server without the agent.
      for (const refused of [asWindow(ThreadId.make("other")), asWindow(null), named]) {
        assert.equal((yield* Effect.flip(refused)).code, "invalid_request");
      }
    }),
  ),
);

it.effect("an owner's run uses an entry saved in another project by name, with no card", () =>
  withHarness({ projectId: projectB }, ({ mcp, vault, secrets, harness }) =>
    Effect.gen(function* () {
      const entry = yield* vault.create(password());
      const listed = yield* mcp.listSecrets(scope);
      assert.deepEqual(listed, {
        entries: [
          { name: "Acme login", kind: "password", username: "octocat", domains: ["acme.example"] },
        ],
      });

      const result = yield* mcp.requestSecret(scope, {
        label: "Acme",
        reason: "Sign in to Acme.",
        name: "Acme login",
      });
      assert.equal(result.status, "saved");
      assert.isTrue(Option.isNone(yield* Queue.poll(harness.pendingRecorded)), "no card");
      const [item] = Array.from(harness.items.values());
      assert.equal(item?.secretStatus, "saved");
      assert.deepEqual(item?.vault, { entryId: entry.id, entryName: "Acme login" });

      assert.isTrue("secretRef" in result);
      const ref = "secretRef" in result ? result.secretRef : undefined;
      assert.equal(yield* secrets.consume({ ref: ref!, projectId: projectB }), VALUE);
      const used = yield* vault.get(entry.id);
      assert.include(used.lastUse, { threadId, delivery: "secretRef" });
      assert.isUndefined(used.lastUse?.accountId);
      assertNoValue(harness, listed, result);
    }),
  ),
);

it.effect("a group run's use its bot's owner approved takes the entry with no second card", () =>
  withHarness(
    { projectId: projectB, actingAccountId: "user-alice" },
    ({ mcp, vault, secrets, harness }) =>
      Effect.gen(function* () {
        const entry = yield* vault.create(password());
        const approved = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(Effect.provideService(GroupOwnerApproved, true));
        const result = yield* approved(
          mcp.requestSecret(scope, { label: "Acme", reason: "Sign in.", name: "Acme login" }),
        );
        assert.equal(result.status, "saved");
        assert.isTrue(Option.isNone(yield* Queue.poll(harness.pendingRecorded)), "no card");
        const ref = "secretRef" in result ? result.secretRef : undefined;
        assert.equal(yield* secrets.consume({ ref: ref!, projectId: projectB }), VALUE);
        // Recorded as the member's use, not the owner's own.
        assert.include((yield* vault.get(entry.id)).lastUse, { accountId: "user-alice" });

        // A secret nobody saved: no card goes out, which no one would be told to answer.
        for (const input of [
          { label: "Acme", reason: "Sign in." },
          { label: "Acme", reason: "Sign in.", name: "Nobody saved this" },
        ]) {
          const refused = yield* approved(mcp.requestSecret(scope, input)).pipe(Effect.flip);
          assert.equal(refused.code, "invalid_request");
          assert.include(refused.message, "saved in the vault");
        }
        assert.isTrue(Option.isNone(yield* Queue.poll(harness.pendingRecorded)), "still no card");
      }),
  ),
);

it.effect("a file delivery writes the entry for the agent's commands", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "vault-mcp-test-" });
    yield* withHarness({ projectId: projectB, directory }, ({ mcp, vault, harness }) =>
      Effect.gen(function* () {
        const entry = yield* vault.create(password({ kind: "token", name: "ACME_TOKEN" }));
        const result = yield* mcp.requestSecret(scope, {
          label: "Acme token",
          reason: "For the CLI.",
          name: "ACME_TOKEN",
          delivery: "file",
        });
        assert.isTrue("file" in result);
        const file = "file" in result ? result.file : "";
        assert.equal(yield* fs.readFileString(file), VALUE);
        const [item] = Array.from(harness.items.values());
        assert.equal(item?.delivery, "file");
        assert.equal((yield* vault.get(entry.id)).lastUse?.delivery, "file");
        assertNoValue(harness, result);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("an entry scoped to another project stays hidden and unusable until allowed", () =>
  withHarness({ projectId: projectB }, ({ mcp, vault }) =>
    Effect.gen(function* () {
      const entry = yield* vault.create(password({ scope: { projects: [projectA] } }));
      assert.deepEqual(yield* mcp.listSecrets(scope), { entries: [] });
      const refused = yield* mcp
        .requestSecret(scope, { label: "Acme", reason: "Sign in.", name: "Acme login" })
        .pipe(Effect.flip);
      assert.equal(refused.code, "out_of_scope");

      yield* vault.allowProject({ id: entry.id, projectId: projectB });
      assert.equal((yield* mcp.listSecrets(scope)).entries.length, 1);
      const result = yield* mcp.requestSecret(scope, {
        label: "Acme",
        reason: "Sign in.",
        name: "Acme login",
        clientRequestId: "after-allow",
      });
      assert.equal(result.status, "saved");
    }),
  ),
);

it.effect("two entries with one name visible to the project make a by-name request ambiguous", () =>
  withHarness({ projectId: projectB }, ({ mcp, harness }) =>
    Effect.gen(function* () {
      // As vault sync can bring in: create refuses a taken name, so write the records directly.
      for (const id of ["entry-one", "entry-two"]) {
        harness.stored.set(
          `vault-entry-${id}`,
          new TextEncoder().encode(
            JSON.stringify({
              ...password(),
              id,
              version: 1,
              createdAt: "2026-11-24T00:00:00.000Z",
              updatedAt: "2026-11-24T00:00:00.000Z",
            }),
          ),
        );
      }
      const refused = yield* mcp
        .requestSecret(scope, { label: "Acme", reason: "Sign in.", name: "Acme login" })
        .pipe(Effect.flip);
      assert.equal(refused.code, "ambiguous_name");
      assert.deepEqual(harness.dispatched, []);
    }),
  ),
);

it.effect("an unknown name falls back to the card", () =>
  withHarness({ projectId: projectB }, ({ mcp, secrets, harness }) =>
    Effect.gen(function* () {
      const fiber = yield* mcp
        .requestSecret(scope, { label: "Acme", reason: "Sign in.", name: "Nothing like it" })
        .pipe(Effect.forkChild);
      const turnItemId = yield* Queue.take(harness.pendingRecorded);
      assert.isUndefined(harness.items.get(turnItemId)?.vault);
      yield* secrets.answer({ threadId, turnItemId, answer: { type: "decline" } });
      assert.deepEqual(yield* Fiber.join(fiber), {
        status: "declined",
        note: SECRET_REQUEST_UNSAVED_NOTE.declined,
      });
    }),
  ),
);

it.effect("a collaborator's run waits for the owner's approval, once per use", () =>
  withHarness(
    { projectId: projectB, actingAccountId: "user-bob" },
    ({ mcp, vault, secrets, harness }) =>
      Effect.gen(function* () {
        const entry = yield* vault.create(password());
        const listed = yield* mcp.listSecrets(scope).pipe(Effect.flip);
        assert.equal(listed.code, "not_allowed");
        // A group run's call its bot's owner approved lists the names.
        const approved = yield* mcp
          .listSecrets(scope)
          .pipe(Effect.provideService(GroupOwnerApproved, true));
        assert.equal(approved.entries.length, 1);

        const ask = (clientRequestId: string, timeoutMs?: number) =>
          mcp
            .requestSecret(scope, {
              label: "Acme",
              reason: "Sign in.",
              name: "Acme login",
              clientRequestId,
              ...(timeoutMs === undefined ? {} : { timeoutMs }),
            })
            .pipe(Effect.forkChild);

        const allowed = yield* ask("first");
        const first = yield* Queue.take(harness.pendingRecorded);
        assert.deepEqual(harness.items.get(first)?.vault, {
          entryId: entry.id,
          entryName: "Acme login",
          requestedByAccountId: "user-bob",
        });
        assert.isUndefined((yield* vault.get(entry.id)).lastUse, "nothing is used before approval");
        yield* secrets.answerVaultApproval({ threadId, turnItemId: first, decision: "allow" });
        const again = yield* secrets
          .answerVaultApproval({ threadId, turnItemId: first, decision: "deny" })
          .pipe(Effect.flip);
        assert.equal(again.reason, "already_answered");
        const result = yield* Fiber.join(allowed);
        const ref = "secretRef" in result ? result.secretRef : undefined;
        assert.equal(yield* secrets.consume({ ref: ref!, projectId: projectB }), VALUE);
        assert.equal((yield* vault.get(entry.id)).lastUse?.accountId, "user-bob");

        const denied = yield* ask("second");
        const second = yield* Queue.take(harness.pendingRecorded);
        assert.notEqual(second, first, "each use asks again");
        yield* secrets.answerVaultApproval({ threadId, turnItemId: second, decision: "deny" });
        assert.equal((yield* Fiber.join(denied).pipe(Effect.flip)).code, "approval_denied");

        const timedOut = yield* ask("third", 1_000);
        yield* Queue.take(harness.pendingRecorded);
        yield* TestClock.adjust("1 second");
        assert.equal((yield* Fiber.join(timedOut).pipe(Effect.flip)).code, "approval_denied");

        const ended = yield* ask("fourth");
        yield* Queue.take(harness.pendingRecorded);
        yield* harness.endRun("completed");
        assert.equal((yield* Fiber.join(ended).pipe(Effect.flip)).code, "approval_denied");
        assertNoValue(harness, result);
      }),
  ),
);

it.effect("work a collaborator's run started, like a scheduled task, is held to approval too", () =>
  // A child thread, delegated task or scheduled task inherits the acting account, so its
  // run reaches the vault as the collaborator's would.
  withHarness({ projectId: projectB, actingAccountId: "user-bob" }, ({ mcp, vault, harness }) =>
    Effect.gen(function* () {
      yield* vault.create(password());
      const fiber = yield* mcp
        .requestSecret(scope, { label: "Acme", reason: "Nightly sync.", name: "Acme login" })
        .pipe(Effect.forkChild);
      const turnItemId = yield* Queue.take(harness.pendingRecorded);
      assert.equal(harness.items.get(turnItemId)?.vault?.requestedByAccountId, "user-bob");
      assert.equal(harness.items.get(turnItemId)?.secretStatus, "pending");
      yield* Fiber.interrupt(fiber);
    }),
  ),
);

const askFor = (
  mcp: OrchestratorMcpService.OrchestratorMcpService["Service"],
  input: Partial<
    Parameters<OrchestratorMcpService.OrchestratorMcpService["Service"]["requestSecret"]>[1]
  >,
) =>
  mcp
    .requestSecret(scope, { label: "Acme login", reason: "Sign in to acme.example.", ...input })
    .pipe(Effect.forkChild);

it.effect("a card records the page the agent asked on, never the hosts it wrote", () =>
  withHarness(
    {
      projectId: projectB,
      pages: ["https://docs.other.example/help", "https://login.acme.example/session"],
    },
    ({ mcp, secrets, harness }) =>
      Effect.gen(function* () {
        const fiber = yield* askFor(mcp, {
          url: "https://evil.example/login",
          reason: "Sign in at https://evil.example.",
        });
        const turnItemId = yield* Queue.take(harness.pendingRecorded);
        assert.equal(harness.items.get(turnItemId)?.site, "login.acme.example");
        // An older client answers without a site; the recorded one still binds.
        yield* secrets.answer({ threadId, turnItemId, answer: { type: "save", secret: VALUE } });
        const result = yield* Fiber.join(fiber);
        const ref = "secretRef" in result ? result.secretRef : undefined;
        assert.deepEqual((yield* secrets.fillTarget({ ref: ref!, projectId: projectB })).site, {
          type: "domains",
          domains: ["login.acme.example"],
        });
        assertNoValue(harness, result);

        // No page open: nothing is recorded, whatever the request names.
        harness.pages.urls = ["about:blank"];
        const unbound = yield* askFor(mcp, { clientRequestId: "no-page" });
        const second = yield* Queue.take(harness.pendingRecorded);
        assert.isUndefined(harness.items.get(second)?.site);
        yield* secrets.answer({
          threadId,
          turnItemId: second,
          answer: { type: "save", secret: VALUE },
        });
        const free = yield* Fiber.join(unbound);
        const freeRef = "secretRef" in free ? free.secretRef : undefined;
        assert.deepEqual((yield* secrets.fillTarget({ ref: freeRef!, projectId: projectB })).site, {
          type: "any",
        });

        // The newest page's host cannot be bound: no older tab's host stands in for it.
        harness.pages.urls = ["https://login.acme.example/", "https://github.io/"];
        const local = yield* askFor(mcp, { clientRequestId: "local-page" });
        assert.isUndefined(harness.items.get(yield* Queue.take(harness.pendingRecorded))?.site);
        yield* Fiber.interrupt(local);
      }),
  ),
);

it.effect("a file request or a card with fields records no site", () =>
  withHarness({ projectId: projectB, pages: ["https://acme.example/"] }, ({ mcp, harness }) =>
    Effect.gen(function* () {
      const fiber = yield* askFor(mcp, { delivery: "file" });
      const turnItemId = yield* Queue.take(harness.pendingRecorded);
      assert.isUndefined(harness.items.get(turnItemId)?.site);
      yield* Fiber.interrupt(fiber);
    }),
  ),
);

const noDomains = () => password({ domains: [] });

it.effect("an entry without domains asks the owner to confirm the site, once", () =>
  withHarness(
    { projectId: projectB, pages: ["https://login.acme.example/"] },
    ({ mcp, vault, secrets, harness }) =>
      Effect.gen(function* () {
        const entry = yield* vault.create(noDomains());
        // Without forPage the owner's run takes it with no card, as before.
        const plain = yield* mcp.requestSecret(scope, {
          label: "Acme",
          reason: "Sign in.",
          name: "Acme login",
        });
        assert.isTrue(Option.isNone(yield* Queue.poll(harness.pendingRecorded)), "no card");
        const plainRef = "secretRef" in plain ? plain.secretRef : undefined;
        assert.deepEqual(
          (yield* secrets.fillTarget({ ref: plainRef!, projectId: projectB })).site,
          { type: "unconfirmed" },
        );
        // Other secretRef tools take it unchanged.
        assert.equal(yield* secrets.consume({ ref: plainRef!, projectId: projectB }), VALUE);

        const fiber = yield* askFor(mcp, {
          name: "Acme login",
          forPage: true,
          clientRequestId: "for-page",
        });
        const turnItemId = yield* Queue.take(harness.pendingRecorded);
        const card = harness.items.get(turnItemId);
        assert.deepEqual(JSON.parse(JSON.stringify(card?.vault)), {
          entryId: entry.id,
          entryName: "Acme login",
          confirmSite: true,
        });
        assert.equal(card?.site, "login.acme.example");
        yield* secrets.answerVaultApproval({ threadId, turnItemId, decision: "allow" });
        const result = yield* Fiber.join(fiber);
        const ref = "secretRef" in result ? result.secretRef : undefined;
        assert.deepEqual((yield* secrets.fillTarget({ ref: ref!, projectId: projectB })).site, {
          type: "domains",
          domains: ["login.acme.example"],
        });
        assert.deepEqual((yield* vault.get(entry.id)).domains, ["login.acme.example"]);

        // Its domains now set, the next use asks nothing.
        yield* mcp.requestSecret(scope, {
          label: "Acme",
          reason: "Sign in.",
          name: "Acme login",
          forPage: true,
          clientRequestId: "after-confirm",
        });
        assert.isTrue(Option.isNone(yield* Queue.poll(harness.pendingRecorded)), "no card again");
        assertNoValue(harness, plain, result);
      }),
  ),
);

it.effect("forPage with no page open asks the agent to open it first", () =>
  withHarness({ projectId: projectB }, ({ mcp, vault, harness }) =>
    Effect.gen(function* () {
      yield* vault.create(noDomains());
      const refused = yield* mcp
        .requestSecret(scope, {
          label: "Acme",
          reason: "Sign in.",
          name: "Acme login",
          forPage: true,
        })
        .pipe(Effect.flip);
      assert.equal(refused.code, "invalid_request");
      assert.include(refused.message, "Open the login page");
      assert.deepEqual(harness.dispatched, []);
    }),
  ),
);

it.effect("another account's run confirms the site on its one approval card", () =>
  withHarness(
    { projectId: projectB, actingAccountId: "user-bob", pages: ["https://acme.example/login"] },
    ({ mcp, vault, secrets, harness }) =>
      Effect.gen(function* () {
        const entry = yield* vault.create(noDomains());
        const fiber = yield* askFor(mcp, { name: "Acme login", forPage: true });
        const turnItemId = yield* Queue.take(harness.pendingRecorded);
        assert.deepEqual(harness.items.get(turnItemId)?.vault, {
          entryId: entry.id,
          entryName: "Acme login",
          requestedByAccountId: "user-bob",
          confirmSite: true,
        });
        yield* secrets.answerVaultApproval({
          threadId,
          turnItemId,
          decision: "allow",
          site: "accounts.acme.example",
        });
        assert.isTrue(Option.isNone(yield* Queue.poll(harness.pendingRecorded)), "one card only");
        const result = yield* Fiber.join(fiber);
        assert.equal(result.status, "saved");
        assert.deepEqual((yield* vault.get(entry.id)).domains, ["accounts.acme.example"]);
      }),
  ),
);

it.effect("a group run cannot ask to confirm a site and gets no card", () =>
  withHarness(
    { projectId: projectB, actingAccountId: "user-alice", pages: ["https://acme.example/login"] },
    ({ mcp, vault, harness }) =>
      Effect.gen(function* () {
        yield* vault.create(noDomains());
        const refused = yield* mcp
          .requestSecret(scope, {
            label: "Acme",
            reason: "Sign in.",
            name: "Acme login",
            forPage: true,
          })
          .pipe(Effect.provideService(GroupOwnerApproved, true), Effect.flip);
        assert.equal(refused.code, "invalid_request");
        assert.include(refused.message, "group chat");
        assert.deepEqual(harness.dispatched, []);
      }),
  ),
);
