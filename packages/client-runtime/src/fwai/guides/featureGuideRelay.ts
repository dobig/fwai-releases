// fwai: the account's guide marks on the relay, as the account signed in here.
import type { FeatureGuideSeen } from "@t3tools/contracts/fwai/relayApi";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type { Atom, AtomRegistry } from "effect/reactivity";

import * as ClientCapabilities from "../../platform/capabilities.ts";
import * as FwaiChatRelay from "../../relay/fwaiChatRelay.ts";
import * as ManagedRelay from "../../relay/managedRelay.ts";
import * as RelaySharedThreads from "../../relay/sharedThreads.ts";
import { createRuntimeCommand, runAtomCommand } from "../../state/runtime.ts";
import type { FeatureGuideRelay } from "./featureGuideController.ts";

const isAccount = (account: string) =>
  ClientCapabilities.CloudSession.pipe(
    Effect.flatMap((session) => session.identity),
    Effect.map((identity) => Option.isSome(identity) && identity.value.accountId === account),
  );

/** Null when another account is signed in by the time the token is there. */
const callAs = Effect.fn("featureGuides.callAs")(function* <A>(
  account: string,
  request: FwaiChatRelay.FwaiChatRequest<A, FwaiChatRelay.FwaiChatCallError>,
) {
  if (!(yield* isAccount(account))) return null;
  const session = yield* ClientCapabilities.CloudSession;
  const clerkToken = yield* session.clerkToken;
  if (!(yield* isAccount(account))) return null;
  const relay = yield* ManagedRelay.ManagedRelayClient;
  return yield* relay.chatCall({ clerkToken, request });
});

export const listSeenGuides = (account: string) =>
  callAs(account, FwaiChatRelay.listSeenFeatureGuides).pipe(
    Effect.map((answer) => answer?.seen ?? ("unreachable" as const)),
    Effect.catch((error) =>
      Effect.succeed(
        error._tag === "ManagedRelayRequestFailedError" &&
          error.status === 404 &&
          error.relayError === undefined
          ? ("unsupported" as const)
          : ("unreachable" as const),
      ),
    ),
  );

export const markGuideSeen = (account: string, seen: FeatureGuideSeen) =>
  callAs(account, FwaiChatRelay.markFeatureGuideSeen(seen)).pipe(
    Effect.map((answer) => answer !== null),
    Effect.orElseSucceed(() => false),
  );

/**
 * While mounted, checks for guides each time the relay's push channel (re)connects: the relay
 * answers again, also after an outage the device's own network state never showed.
 */
export const createFeatureGuideRecheckAtom = <R, E>(
  runtime: Atom.AtomRuntime<RelaySharedThreads.RelaySharedThreads | R, E>,
  guides: { readonly check: () => Promise<void> },
) =>
  runtime.atom(
    RelaySharedThreads.RelaySharedThreads.pipe(
      Effect.flatMap((shared) =>
        Stream.fromPubSub(shared.chatChanges).pipe(
          Stream.filter((change) => change.type === "catch-up" && change.reason === "opened"),
          Stream.runForEach(() => Effect.sync(() => void guides.check())),
        ),
      ),
    ),
  );

export function createFeatureGuideRelay<R, E>(
  runtime: Atom.AtomRuntime<
    ManagedRelay.ManagedRelayClient | ClientCapabilities.CloudSession | R,
    E
  >,
  registry: AtomRegistry.AtomRegistry,
): FeatureGuideRelay {
  const list = createRuntimeCommand(runtime, {
    label: "feature-guides:list",
    execute: (account: string) => listSeenGuides(account),
  });
  const mark = createRuntimeCommand(runtime, {
    label: "feature-guides:mark",
    execute: (input: { readonly account: string; readonly seen: FeatureGuideSeen }) =>
      markGuideSeen(input.account, input.seen),
  });
  return {
    list: async (account) => {
      const result = await runAtomCommand(registry, list, account, { reportFailure: false });
      return result._tag === "Success" ? result.value : "unreachable";
    },
    mark: async (account, seen) => {
      const result = await runAtomCommand(
        registry,
        mark,
        { account, seen },
        { reportFailure: false },
      );
      return result._tag === "Success" && result.value;
    },
  };
}
