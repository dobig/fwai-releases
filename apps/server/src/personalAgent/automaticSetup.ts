// The first automatic turn-on, for an account that never had the agent.
import * as NodeUtil from "node:util";

import {
  EMPTY_PERSONAL_AGENT_PERMISSIONS,
  PersonalAgentPermissions,
  type PersonalAgentPermissions as Permissions,
  type ProviderInstanceConfigMap,
  type ServerProvider,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { isCloudEnvironment } from "../fwai/localExec/LocalExecService.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ProviderInstanceRegistryMutator from "../provider/ProviderInstanceRegistryMutator.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { PersonalAgentConfig } from "./PersonalAgentStore.ts";

/** Handling a request at all, replies and shares wait for the owner; turning the agent on by hand keeps the defaults. */
const AUTOMATIC_PERSONAL_AGENT_PERMISSIONS: Permissions = {
  ...EMPTY_PERSONAL_AGENT_PERMISSIONS,
  allProjects: { readFolder: "auto", readThreads: "auto", send: "auto", start: "auto" },
  share: "ask",
};

const samePermissions = Schema.toEquivalence(PersonalAgentPermissions);

/**
 * Whether the owner never turned the agent on here nor changed its settings. Its folder alone does
 * not count: a setup that failed halfway leaves one.
 */
const isNeverSetUp = (config: PersonalAgentConfig): boolean =>
  config.threadId === null &&
  config.providerInstanceId === null &&
  config.instructions === "" &&
  samePermissions(config.permissions, EMPTY_PERSONAL_AGENT_PERMISSIONS);

/** The grants an automatic turn-on brings; null for a setup the owner already has. */
export const automaticPermissions = (config: PersonalAgentConfig): Permissions | null =>
  isNeverSetUp(config) ? AUTOMATIC_PERSONAL_AGENT_PERMISSIONS : null;

/** The stored `handle`, to lay under permissions that may not name it. */
export const handleOf = ({ handle }: Permissions): Pick<Permissions, "handle"> =>
  handle === undefined ? {} : { handle };

/**
 * The one write that ends a claim's setup, on the settings as they are by then. Nobody chose this turn-on,
 * so a colleague's request waits for the owner's consent unless they had said otherwise.
 */
export const finishClaim = (config: PersonalAgentConfig): PersonalAgentConfig =>
  config.claim === null
    ? config
    : {
        ...config,
        enabled: true,
        threadId: config.claim.threadId,
        providerInstanceId: config.claim.modelSelection.instanceId,
        permissions: {
          handle: "ask",
          ...handleOf(config.permissions),
          ...(config.claim.permissions ?? config.permissions),
        },
        claim: null,
      };

/**
 * Brings the provider instances up to the saved settings. Turning the Gateway on replaces them a
 * moment after clients hear of it; reconciling here waits for a replacement under way, does one
 * not begun yet, and is nothing once it is done.
 */
export const makeApplyCurrentSettings = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const { reconcile } = yield* ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator;
  const cloud = yield* isCloudEnvironment.pipe(Effect.orDie);
  const wanted = settings.getSettings.pipe(
    Effect.map((current) => deriveProviderInstanceConfigMap(current, { cloud })),
  );
  return Effect.gen(function* () {
    let applied: ProviderInstanceConfigMap | null = null;
    let next = yield* wanted;
    // Settings saved meanwhile may have been applied before these.
    while (!NodeUtil.isDeepStrictEqual(applied, next)) {
      yield* reconcile(next).pipe(Effect.uninterruptible);
      applied = next;
      next = yield* wanted;
    }
  }).pipe(Effect.withSpan("PersonalAgentService.applyCurrentSettings"));
});

/** What a working Claude reports, on a plan, an API key, a custom endpoint or the fwai Gateway. */
const isReady = (provider: ServerProvider) =>
  provider.enabled &&
  provider.installed &&
  provider.status === "ready" &&
  provider.auth.status !== "unauthenticated";

/** An answer that says otherwise may predate the first check, so the provider is checked again. */
export const canRunNow = Effect.fn("PersonalAgentService.canRunNow")(function* ({
  snapshot,
}: ProviderInstance) {
  if (isReady(yield* snapshot.getSnapshot)) return true;
  return yield* snapshot.refresh.pipe(
    Effect.map(isReady),
    Effect.catchCause(() => Effect.succeed(false)),
  );
});
