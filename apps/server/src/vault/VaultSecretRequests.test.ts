// The vault side of SecretRequests (VaultSecretRequests): vault answers, Save to vault, owner
// approvals, owner runs using an entry with no card, and form fills.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
  VaultEntryId,
  type OrchestrationV2SecretRequestVault,
  type OrchestrationV2ServerCommand,
  type VaultScope,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as VaultService from "./VaultService.ts";
import { withVault } from "./VaultService.testkit.ts";

const threadId = ThreadId.make("thread-orchestrator");
const turnItemId = TurnItemId.make("turn-item:secret-request:1");
const projectId = ProjectId.make("project-1");
const noSecretProviders = SecretResolver.layer({
  drivers: [],
  secretProviders: Effect.succeed({}),
}).pipe(Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)));

const withService = <A, E>(
  body: (input: {
    readonly service: SecretRequests.SecretRequests["Service"];
    readonly stored: Map<string, Uint8Array>;
    readonly dispatched: Array<OrchestrationV2ServerCommand>;
    readonly vault: VaultService.VaultService["Service"];
  }) => Effect.Effect<A, E>,
  options: {
    readonly fields?: ReadonlyArray<{ readonly name: string; readonly label: string }>;
    readonly closedFirst?: boolean;
    readonly failedRecords?: number;
    readonly vault?: OrchestrationV2SecretRequestVault;
    readonly actingAccountId?: string;
  } = {},
) =>
  Effect.gen(function* () {
    const stored = new Map<string, Uint8Array>();
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    let secretStatus = "pending";
    let failedRecords = options.failedRecords ?? 0;
    const layerDependencies = Layer.mergeAll(
      NodeCrypto.layer,
      NodeServices.layer,
      noSecretProviders,
      Layer.succeed(
        ServerSecretStore.ServerSecretStore,
        ServerSecretStore.ServerSecretStore.of({
          get: (name) => Effect.yieldNow.pipe(Effect.as(Option.fromNullishOr(stored.get(name)))),
          set: (name, value) => Effect.sync(() => void stored.set(name, value)),
          listNames: (prefix) =>
            Effect.sync(() => Array.from(stored.keys()).filter((name) => name.startsWith(prefix))),
          create: (name, value) =>
            stored.has(name)
              ? Effect.fail(
                  new ServerSecretStore.SecretStorePersistError({
                    resource: name,
                    cause: new PlatformError.PlatformError(
                      new PlatformError.SystemError({
                        _tag: "AlreadyExists",
                        module: "FileSystem",
                        method: "open",
                      }),
                    ),
                  } as never),
                )
              : Effect.sync(() => void stored.set(name, value)),
          getOrCreateRandom: (name, bytes) =>
            Effect.sync(() => {
              const existing = stored.get(name);
              if (existing) return existing;
              const value = new Uint8Array(bytes).fill(7);
              stored.set(name, value);
              return value;
            }),
          remove: (name) => Effect.sync(() => void stored.delete(name)),
        }),
      ),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        // Reads yield like a real store, so two answers can both see a pending card.
        getThreadRecords: () =>
          Effect.yieldNow.pipe(
            Effect.as({
              thread: { projectId },
              runs: [
                {
                  id: "run-1",
                  status: "running",
                  ...(options.actingAccountId === undefined
                    ? {}
                    : { actingAccountId: options.actingAccountId }),
                },
              ],
              turnItems: [
                {
                  id: turnItemId,
                  threadId,
                  runId: "run-1",
                  nodeId: "node-root",
                  type: "secret_request",
                  label: "GitHub token",
                  reason: "Used as GH_TOKEN.",
                  url: "https://github.com/settings/tokens",
                  ...(options.fields === undefined ? {} : { fields: options.fields }),
                  ...(options.vault === undefined ? {} : { vault: options.vault }),
                  secretStatus,
                },
              ],
            } as never),
          ),
        dispatch: (command) => {
          if (command.type === "secret_request.record" && failedRecords > 0) {
            failedRecords -= 1;
            return Effect.fail(new Error("orchestrator unavailable") as never);
          }
          return Effect.sync(() => {
            dispatched.push(command);
            if (options.closedFirst && command.type === "secret_request.record") {
              secretStatus = "cancelled";
            } else if (command.type === "secret_request.record" && secretStatus === "pending") {
              secretStatus = command.secretStatus;
            }
            return {} as never;
          });
        },
      }),
    );
    return yield* Effect.gen(function* () {
      const service = yield* SecretRequests.SecretRequests;
      const vault = yield* VaultService.VaultService;
      return yield* body({ service, stored, dispatched, vault });
    }).pipe(
      Effect.provide(SecretRequests.layer.pipe(Layer.provideMerge(withVault(layerDependencies)))),
    );
  });

// An entry with a fixed id, so the approval card can name it before the service starts.
const seedEntry = (stored: Map<string, Uint8Array>, id: VaultEntryId) =>
  stored.set(
    `vault-entry-${id}`,
    new TextEncoder().encode(
      JSON.stringify({
        id,
        name: "GitHub",
        kind: "password",
        domains: ["github.com"],
        scope: "global",
        value: "vault-value-hunter2",
        version: 1,
        createdAt: "2026-11-24T00:00:00.000Z",
        updatedAt: "2026-11-24T00:00:00.000Z",
      }),
    ),
  );

it.effect("a form fill uses only a vault-backed ref, once, and leaves a typed one usable", () =>
  withService(({ service, stored }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "save", secret: "ghp_secret" },
      });
      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      assert.isUndefined(yield* service.consumeForFill({ ref, projectId }));

      const name = `secret-request-${ref.slice("secret-ref:".length)}`;
      const record = JSON.parse(new TextDecoder().decode(stored.get(name)));
      stored.set(name, new TextEncoder().encode(JSON.stringify({ ...record, entryId: "entry-1" })));
      assert.equal(yield* service.consumeForFill({ ref, projectId }), "entry-1");
      const again = yield* service.consumeForFill({ ref, projectId }).pipe(Effect.flip);
      assert.equal(again.reason, "ref_unavailable");
    }),
  ),
);

const VAULT_VALUE = "vault-value-hunter2";
const vaultEntry = (scope: VaultScope = "global", name = "Acme login") => ({
  name,
  kind: "password" as const,
  domains: ["github.com"],
  scope,
  value: VAULT_VALUE,
});
const leaks = (value: unknown) => JSON.stringify(value).includes(VAULT_VALUE);

it.effect(
  "a card answered with a vault entry hands over a ref and the card learns only saved",
  () =>
    withService(
      ({ service, dispatched, vault }) =>
        Effect.gen(function* () {
          const entry = yield* vault.create(vaultEntry({ projects: [projectId] }));
          yield* service.answer({
            threadId,
            turnItemId,
            answer: { type: "vault", entryId: entry.id },
          });
          assert.equal(dispatched.length, 1);
          assert.include(dispatched[0] as object, { secretStatus: "saved" });
          assert.notProperty(dispatched[0] as object, "vault");
          assert.isFalse(JSON.stringify(dispatched).includes("Acme"));
          assert.isFalse(leaks(dispatched));

          const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
          assert.equal(yield* service.consumeForFill({ ref, projectId }), entry.id);
          const used = yield* vault.get(entry.id);
          assert.include(used.lastUse, {
            threadId,
            accountId: "user-bob",
            delivery: "secretRef",
          });
        }),
      { actingAccountId: "user-bob" },
    ),
);

it.effect("an entry from another project is refused until Also allow adds this project", () =>
  withService(({ service, vault }) =>
    Effect.gen(function* () {
      const other = ProjectId.make("project-other");
      const entry = yield* vault.create(vaultEntry({ projects: [other] }));
      const refused = yield* service
        .answer({ threadId, turnItemId, answer: { type: "vault", entryId: entry.id } })
        .pipe(Effect.flip);
      assert.equal(refused.reason, "vault_entry_unavailable");
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "vault", entryId: entry.id, alsoAllowProject: true },
      });
      assert.deepEqual((yield* vault.get(entry.id)).scope, { projects: [other, projectId] });
      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      assert.equal(yield* service.consume({ ref, projectId }), VAULT_VALUE);
    }),
  ),
);

it.effect("a typed answer saved to the vault succeeds or fails with its entry", () =>
  withService(({ service, stored, dispatched, vault }) =>
    Effect.gen(function* () {
      yield* vault.create(vaultEntry());
      const saveToVault = {
        name: "Acme login",
        kind: "password" as const,
        scope: "global" as const,
        domains: ["github.com"],
      };
      const taken = yield* service
        .answer({
          threadId,
          turnItemId,
          answer: { type: "save", secret: "typed-value", saveToVault },
        })
        .pipe(Effect.flip);
      assert.equal(taken.reason, "vault_name_taken");
      assert.equal(dispatched.length, 0);
      assert.isFalse(Array.from(stored.keys()).some((name) => name.startsWith("secret-request-r")));
      assert.isTrue(Option.isNone(yield* service.savedRef({ threadId, turnItemId })));

      yield* service.answer({
        threadId,
        turnItemId,
        answer: {
          type: "save",
          secret: "typed-value",
          saveToVault: { ...saveToVault, name: "Acme backup" },
        },
      });
      const saved = (yield* vault.list()).entries.find((entry) => entry.name === "Acme backup");
      assert.isDefined(saved);
      assert.equal(yield* vault.readValue(saved!.id), "typed-value");
      assert.isFalse(JSON.stringify(dispatched).includes("Acme"));
      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      assert.equal(yield* service.consumeForFill({ ref, projectId }), saved!.id);
    }),
  ),
);

it.effect("a typed answer whose record fails takes its new vault entry back", () =>
  withService(
    ({ service, vault }) =>
      Effect.gen(function* () {
        const failed = yield* service
          .answer({
            threadId,
            turnItemId,
            answer: {
              type: "save",
              secret: "typed-value",
              saveToVault: { name: "GH", kind: "token", scope: "global", domains: [] },
            },
          })
          .pipe(Effect.flip);
        assert.equal(failed.reason, "record_failed");
        assert.deepEqual((yield* vault.list()).entries, []);
      }),
    { failedRecords: 1 },
  ),
);

it.effect("the owner's run uses an entry with no card, shown as Used <name>", () =>
  withService(({ service, dispatched, vault }) =>
    Effect.gen(function* () {
      const entry = yield* vault.create(vaultEntry());
      yield* service.useVaultEntry({
        threadId,
        runId: RunId.make("run-1"),
        nodeId: NodeId.make("node-root"),
        turnItemId,
        projectId,
        entry,
        label: "GitHub login",
        reason: "Sign in to GitHub.",
      });
      assert.include(dispatched[0] as object, { secretStatus: "saved" });
      assert.deepEqual((dispatched[0] as { vault?: unknown }).vault, {
        entryId: entry.id,
        entryName: "Acme login",
      });
      assert.isFalse(leaks(dispatched));
      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      assert.equal(yield* service.consume({ ref, projectId }), VAULT_VALUE);
      const used = yield* vault.get(entry.id);
      assert.isUndefined(used.lastUse?.accountId);
      assert.equal(used.lastUse?.delivery, "secretRef");
    }),
  ),
);

const approvalFor = (entryId: VaultEntryId) => ({
  entryId,
  entryName: "GitHub",
  requestedByAccountId: "user-bob",
});

it.effect("the owner allows another account's run one use; the first answer wins", () =>
  Effect.gen(function* () {
    const entryId = VaultEntryId.make("entry-approval");
    yield* withService(
      ({ service, stored, dispatched, vault }) =>
        Effect.gen(function* () {
          seedEntry(stored, entryId);
          const typed = yield* service
            .answer({ threadId, turnItemId, answer: { type: "save", secret: "typed" } })
            .pipe(Effect.flip);
          assert.equal(typed.reason, "not_found", "an approval takes no typed value");

          yield* service.answerVaultApproval({ threadId, turnItemId, decision: "allow" });
          assert.include(dispatched[0] as object, { secretStatus: "saved" });
          assert.deepEqual((dispatched[0] as { vault?: unknown }).vault, approvalFor(entryId));
          assert.isFalse(leaks(dispatched));
          const again = yield* service
            .answerVaultApproval({ threadId, turnItemId, decision: "deny" })
            .pipe(Effect.flip);
          assert.equal(again.reason, "already_answered");
          const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
          assert.equal(yield* service.consume({ ref, projectId }), VAULT_VALUE);
          assert.equal((yield* vault.get(entryId)).lastUse?.accountId, "user-bob");
        }),
      { vault: approvalFor(entryId), actingAccountId: "user-bob" },
    );
  }),
);

it.effect("a denied approval stores nothing, and a plain card is not an approval", () =>
  Effect.gen(function* () {
    const entryId = VaultEntryId.make("entry-approval");
    yield* withService(
      ({ service, stored, dispatched }) =>
        Effect.gen(function* () {
          seedEntry(stored, entryId);
          yield* service.answerVaultApproval({ threadId, turnItemId, decision: "deny" });
          assert.include(dispatched[0] as object, { secretStatus: "declined" });
          assert.deepEqual((dispatched[0] as { vault?: unknown }).vault, approvalFor(entryId));
          assert.isTrue(Option.isNone(yield* service.savedRef({ threadId, turnItemId })));
          assert.isFalse(leaks(Array.from(stored.keys())));
        }),
      { vault: approvalFor(entryId), actingAccountId: "user-bob" },
    );
    yield* withService(({ service }) =>
      Effect.gen(function* () {
        const refused = yield* service
          .answerVaultApproval({ threadId, turnItemId, decision: "allow" })
          .pipe(Effect.flip);
        assert.equal(refused.reason, "not_found");
      }),
    );
  }),
);

it.effect("a vault entry does not answer a card with fields, and is not marked used", () =>
  withService(
    ({ service, dispatched, vault }) =>
      Effect.gen(function* () {
        const entry = yield* vault.create(vaultEntry());
        const refused = yield* service
          .answer({ threadId, turnItemId, answer: { type: "vault", entryId: entry.id } })
          .pipe(Effect.flip);
        assert.equal(refused.reason, "fields_mismatch");
        assert.equal(dispatched.length, 0);
        assert.isUndefined((yield* vault.get(entry.id)).lastUse);
      }),
    { fields: [{ name: "token", label: "Token" }] },
  ),
);

it.effect("a vault answer that loses to the card closing keeps no value and no use", () =>
  withService(
    ({ service, stored, vault }) =>
      Effect.gen(function* () {
        const entry = yield* vault.create(vaultEntry());
        const lost = yield* service
          .answer({ threadId, turnItemId, answer: { type: "vault", entryId: entry.id } })
          .pipe(Effect.flip);
        assert.equal(lost.reason, "agent_stopped");
        assert.isFalse(
          leaks(
            Array.from(stored.values(), (bytes) => new TextDecoder().decode(bytes)).filter(
              (text) => !text.includes('"version"'),
            ),
          ),
        );
        assert.isUndefined((yield* vault.get(entry.id)).lastUse);
      }),
    { closedFirst: true },
  ),
);

it.effect("a Save to vault answer that loses to the card closing takes its entry back", () =>
  withService(
    ({ service, vault }) =>
      Effect.gen(function* () {
        const lost = yield* service
          .answer({
            threadId,
            turnItemId,
            answer: {
              type: "save",
              secret: "typed-value",
              saveToVault: { name: "GH", kind: "token", scope: "global", domains: [] },
            },
          })
          .pipe(Effect.flip);
        assert.equal(lost.reason, "agent_stopped");
        assert.deepEqual((yield* vault.list()).entries, []);
      }),
    { closedFirst: true },
  ),
);
