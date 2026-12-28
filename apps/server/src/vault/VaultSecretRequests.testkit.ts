// fwai: SecretRequests with its vault side over an in-memory secret store, one secret card and a
// secret provider that reads `fake://` references.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ProjectId,
  SecretProviderId,
  SecretProviderKind,
  ThreadId,
  TurnItemId,
  type OrchestrationV2SecretRequestVault,
  type OrchestrationV2ServerCommand,
  type VaultEntryId,
} from "@t3tools/contracts";
import { defineSecretProviderDriver } from "@t3tools/secret-provider-core/server/driver";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { defineSecretProvider } from "@t3tools/secret-provider-core/shared/definition";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as VaultService from "./VaultService.ts";
import { withVault } from "./VaultService.testkit.ts";

export const threadId = ThreadId.make("thread-orchestrator");
export const turnItemId = TurnItemId.make("turn-item:secret-request:1");
export const projectId = ProjectId.make("project-1");
const FAKE_KIND = SecretProviderKind.make("fake");
const secretProvider = SecretProviderId.make("vault");
/** A secret provider reference whose value is `provider-password`. */
export const providerReference = { provider: secretProvider, reference: "fake://acme/password" };
const fakeSecretProviders = SecretResolver.layer({
  drivers: [
    defineSecretProviderDriver({
      kind: FAKE_KIND,
      definition: defineSecretProvider({
        kind: FAKE_KIND,
        label: "Fake",
        configSchema: Schema.Struct({}),
        isReference: (reference) => reference.startsWith("fake://"),
        referencePlaceholder: "fake://item",
        invalidReferenceMessage: "Use fake://item.",
      }),
      read: (_config, references) =>
        Effect.succeed(
          references.map((reference) =>
            reference === providerReference.reference ? "provider-password" : undefined,
          ),
        ),
    }),
  ],
  secretProviders: Effect.succeed({
    [secretProvider]: { kind: FAKE_KIND, label: "Vault", config: {} },
  }),
}).pipe(Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)));

export const withService = <A, E>(
  body: (input: {
    readonly service: SecretRequests.SecretRequests["Service"];
    readonly stored: Map<string, Uint8Array>;
    readonly dispatched: Array<OrchestrationV2ServerCommand>;
    readonly vault: VaultService.VaultService["Service"];
  }) => Effect.Effect<A, E, SecretRequests.SecretRequests | VaultService.VaultService>,
  options: {
    readonly fields?: ReadonlyArray<{ readonly name: string; readonly label: string }>;
    readonly closedFirst?: boolean;
    readonly failedRecords?: number;
    readonly vault?: OrchestrationV2SecretRequestVault;
    readonly actingAccountId?: string;
    /** The page the agent asked on, as the server recorded it on the card. */
    readonly site?: string;
    readonly delivery?: "file";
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
      fakeSecretProviders,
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
                  ...(options.site === undefined ? {} : { site: options.site }),
                  ...(options.delivery === undefined ? {} : { delivery: options.delivery }),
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
export const seedEntry = (
  stored: Map<string, Uint8Array>,
  id: VaultEntryId,
  domains: ReadonlyArray<string> = ["github.com"],
) =>
  stored.set(
    `vault-entry-${id}`,
    new TextEncoder().encode(
      JSON.stringify({
        id,
        name: "GitHub",
        kind: "password",
        domains,
        scope: "global",
        value: "vault-value-hunter2",
        version: 1,
        createdAt: "2026-11-24T00:00:00.000Z",
        updatedAt: "2026-11-24T00:00:00.000Z",
      }),
    ),
  );
