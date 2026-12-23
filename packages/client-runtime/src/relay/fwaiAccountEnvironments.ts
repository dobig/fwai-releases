// fwai: a tool's request to list, link or unlink the account's environments, run in the client
// whose message started the run with that client's own account session. The list is the one its
// Account page shows (relay discovery, each environment's status checked), plus the tunnel use.
import {
  type AuthEnvironmentScope,
  type AuthSessionState,
  type EnvironmentId,
  type FwaiAccountEnvironment,
  type FwaiAccountEnvironmentLinkMode,
  type FwaiAccountEnvironmentsReport,
  type FwaiClientAction,
  sessionGrantsScope,
} from "@t3tools/contracts";
import type { RelayManagedTunnelUsage } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import * as ClientCapabilities from "../platform/capabilities.ts";
import type {
  FwaiClientActionAnswer,
  FwaiClientActionOutcome,
} from "../state/fwaiClientActions.ts";
import type { EnvironmentCatalogState } from "../state/connections.ts";
import { awaitAtomResult } from "../state/runtime.ts";
import * as Discovery from "./discovery.ts";
import * as ManagedRelay from "./managedRelay.ts";

export class FwaiAccountEnvironmentsError extends Schema.TaggedError<FwaiAccountEnvironmentsError>()(
  "FwaiAccountEnvironmentsError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

/** The report for `current` from the discovery's list and the account's tunnel use. */
function fwaiAccountEnvironmentsReport(
  state: Discovery.RelayEnvironmentDiscoveryState,
  current: EnvironmentId,
  tunnels: RelayManagedTunnelUsage | null,
): FwaiAccountEnvironmentsReport {
  const environments = [...state.environments.values()].map(
    ({ environment, availability }): FwaiAccountEnvironment => ({
      environmentId: environment.environmentId,
      name: environment.label,
      online: availability === "online" ? true : availability === "offline" ? false : null,
      current: environment.environmentId === current,
      link:
        environment.endpoint.providerKind === "cloudflare_tunnel"
          ? "managed_tunnel"
          : "publish_only",
      linkedAt: environment.linkedAt,
    }),
  );
  return { environments, currentEnvironmentId: current, tunnels };
}

/** Lists the account's environments afresh, checking each one's status, as Account does. */
export const readFwaiAccountEnvironments = Effect.fn("fwaiAccountEnvironments.read")(function* (
  current: EnvironmentId,
) {
  const discovery = yield* Discovery.RelayEnvironmentDiscovery;
  yield* discovery.refresh;
  const state = yield* SubscriptionRef.get(discovery.state);
  if (state.offline) {
    return yield* new FwaiAccountEnvironmentsError({
      message: "This app is offline, so it cannot reach fwai Connect.",
    });
  }
  if (Option.isSome(state.error)) {
    return yield* new FwaiAccountEnvironmentsError({
      message: `fwai Connect did not list the account's environments: ${state.error.value.message}`,
      cause: state.error.value,
    });
  }
  if (!state.listed) {
    return yield* new FwaiAccountEnvironmentsError({
      message: "This app is not signed in to fwai Connect; ask the user to sign in first.",
    });
  }
  const session = yield* ClientCapabilities.CloudSession;
  const relay = yield* ManagedRelay.ManagedRelayClient;
  // A relay that predates the usage endpoint fails this read; the list still answers.
  const tunnels = yield* session.clerkToken.pipe(
    Effect.flatMap((clerkToken) => relay.getManagedTunnelUsage({ clerkToken })),
    Effect.option,
  );
  return fwaiAccountEnvironmentsReport(state, current, Option.getOrNull(tunnels));
});

/** How this client reaches `environmentId`; null when it is not an environment it can use now. */
export function fwaiEnvironmentConnection(
  catalog: EnvironmentCatalogState,
  environmentId: EnvironmentId,
): "direct" | "relay" | null {
  const entry = catalog.entries.get(environmentId);
  if (entry === undefined || !entry.enabled || entry.unsupportedReason !== undefined) return null;
  return entry.target._tag === "RelayConnectionTarget" ? "relay" : "direct";
}

// A session that is not on screen may still be connecting; past this the check reads as no.
const SESSION_READ_TIMEOUT_MS = 10_000;

/**
 * Whether this client's session on `environmentId` grants every scope. Reads the session atom
 * mounted, so an environment no page shows is not mistaken for one without the scopes.
 */
export async function fwaiSessionGrants<E>(
  registry: AtomRegistry.AtomRegistry,
  sessionState: Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, E>>,
  scopes: ReadonlyArray<AuthEnvironmentScope>,
): Promise<boolean> {
  const session = await Effect.runPromise(
    awaitAtomResult(registry, sessionState).pipe(
      // Timing out interrupts the read, which releases the session atom it mounted.
      Effect.timeoutOption(SESSION_READ_TIMEOUT_MS),
      Effect.orElseSucceed(() => Option.none<AuthSessionState>()),
    ),
  );
  return (
    Option.isSome(session) && scopes.every((scope) => sessionGrantsScope(session.value, scope))
  );
}

/** What a change asks: the context it was checked in. */
export interface FwaiAccountEnvironmentTarget {
  readonly target: EnvironmentId;
  /** The environment the request came from; its connection carries the answer. */
  readonly current: EnvironmentId;
  /** The account as read just before. */
  readonly before: FwaiAccountEnvironmentsReport;
}

/** A change whose checks all passed; `run` makes it. */
export interface FwaiAccountEnvironmentChange {
  /** Running it cuts the relay route this client's answer travels on. */
  readonly cutsRoute: boolean;
  readonly run: () => Promise<void>;
}

/** What a client does, each with the same code its Settings and Account pages run. */
export interface FwaiAccountEnvironmentsClient {
  /** Lists the account afresh (relay discovery included). */
  readonly read: (current: EnvironmentId) => Promise<FwaiAccountEnvironmentsReport>;
  /** Checks everything a link needs and throws why not; null when it already is so. */
  readonly prepareLink: (
    input: FwaiAccountEnvironmentTarget & {
      readonly mode: FwaiAccountEnvironmentLinkMode | undefined;
    },
  ) => Promise<FwaiAccountEnvironmentChange | null>;
  /** Checks an unlink of a listed environment and throws why not. */
  readonly prepareUnlink: (
    input: FwaiAccountEnvironmentTarget,
  ) => Promise<FwaiAccountEnvironmentChange>;
  /** After a change: what the app's pages cache; `discovery` also relists the account. */
  readonly refreshCaches: (input: {
    readonly target: EnvironmentId;
    readonly discovery: boolean;
  }) => Promise<void>;
  readonly reportFailure?: (error: unknown) => void;
}

type AccountEnvironmentsRequest = Extract<FwaiClientAction, { action: "account_environments" }>;

const answered = (
  report: FwaiAccountEnvironmentsReport,
  extra: { readonly changed?: boolean; readonly settled?: boolean } = {},
): FwaiClientActionOutcome => ({
  type: "ok",
  result: { action: "account_environments", report, ...extra },
});

export async function runFwaiAccountEnvironmentsClientAction(
  client: FwaiAccountEnvironmentsClient,
  request: AccountEnvironmentsRequest,
  environmentId: EnvironmentId,
): Promise<FwaiClientActionOutcome | FwaiClientActionAnswer> {
  if (request.operation === "list") return answered(await client.read(environmentId));
  const target = request.environmentId ?? environmentId;
  const before = await client.read(environmentId);
  const input = { target, current: environmentId, before };
  const listed = before.environments.some((environment) => environment.environmentId === target);
  if (request.operation === "unlink" && !listed) return answered(before, { changed: false });
  const change =
    request.operation === "link"
      ? await client.prepareLink({ ...input, mode: request.mode })
      : await client.prepareUnlink(input);
  if (change === null) return answered(before, { changed: false });
  if (change.cutsRoute) {
    // Every check passed; only the change itself is left, and its answer could not get back.
    return {
      outcome: answered(before, { settled: false }),
      afterAnswer: () => {
        void change
          .run()
          .catch((error: unknown) => client.reportFailure?.(error))
          .finally(() => client.refreshCaches({ target, discovery: true }));
      },
    };
  }
  try {
    await change.run();
  } finally {
    // The read below relists the account itself.
    await client.refreshCaches({ target, discovery: false });
  }
  return answered(await client.read(environmentId), { changed: true });
}
