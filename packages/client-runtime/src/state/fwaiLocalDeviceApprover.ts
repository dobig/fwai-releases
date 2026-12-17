// fwai: a desktop's local server links to the account's cloud environment as its own device.
// The cloud holds a new device for approval; this desktop's UI, already connected there,
// approves its own local server, matched by the key's verification code, and no other device.
import {
  type AuthAccessSnapshot,
  connectDeviceVerificationCode,
  type EnvironmentId,
  type FwaiLocalDeviceState,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { Atom, type AtomRegistry } from "effect/reactivity";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import { subscribeDynamicWithSession } from "../rpc/client.ts";
import { applyAuthAccessStreamEvent, EMPTY_AUTH_ACCESS_SNAPSHOT } from "./auth.ts";
import { followStreamInEnvironment } from "./environmentStreams.ts";

const RETRY_REFUSED_AFTER = Duration.minutes(2);

/** The cloud environment and code to approve while the local server waits, else none. */
export function pendingLocalApproval(
  state: FwaiLocalDeviceState,
): Option.Option<{ readonly environmentId: EnvironmentId; readonly verificationCode: string }> {
  const { connection, proofKeyThumbprint } = state;
  return connection.reason === "awaiting-device-approval" &&
    connection.environmentId !== null &&
    proofKeyThumbprint !== null
    ? Option.some({
        environmentId: connection.environmentId,
        verificationCode: connectDeviceVerificationCode(proofKeyThumbprint),
      })
    : Option.none();
}

/** The pending connect request showing `verificationCode`, if the cloud lists one. */
export function findPendingConnectRequest(
  snapshot: AuthAccessSnapshot,
  verificationCode: string,
): string | null {
  return (
    snapshot.pairingLinks.find(
      (link) => link.connectDeviceRequest?.verificationCode === verificationCode,
    )?.id ?? null
  );
}

export function createFwaiLocalDeviceApprover<R, E>(input: {
  readonly runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly approve: (environmentId: EnvironmentId, pairingLinkId: string) => Promise<void>;
}) {
  /** Watches `localEnvironmentId` until the returned function is called. */
  return (localEnvironmentId: EnvironmentId): (() => void) => {
    const quiet = {
      onDefect: (cause: unknown) => Effect.logWarning("local device state failed", { cause }),
      onExpectedFailure: (cause: unknown) =>
        Effect.logInfo("local device state refused", { cause }),
      retryExpectedFailureAfter: RETRY_REFUSED_AFTER,
    };
    const approveIn = (pending: {
      readonly environmentId: EnvironmentId;
      readonly verificationCode: string;
    }) =>
      followStreamInEnvironment(
        pending.environmentId,
        subscribeDynamicWithSession(WS_METHODS.subscribeAuthAccess, () => Effect.succeed({}), {
          ...quiet,
          onExpectedFailure: (cause: unknown) =>
            Effect.logInfo("cloud access list refused", { cause }),
        }),
      ).pipe(
        Stream.map(([, event]) => event),
        Stream.scan(() => EMPTY_AUTH_ACCESS_SNAPSHOT, applyAuthAccessStreamEvent),
        Stream.map((snapshot) => findPendingConnectRequest(snapshot, pending.verificationCode)),
        Stream.filter((id): id is string => id !== null),
        Stream.take(1),
        Stream.mapEffect((pairingLinkId) =>
          Effect.promise(() => input.approve(pending.environmentId, pairingLinkId)).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("approving the local device failed", { cause }),
            ),
          ),
        ),
      );

    const approvals = followStreamInEnvironment(
      localEnvironmentId,
      subscribeDynamicWithSession(WS_METHODS.localDeviceSubscribe, () => Effect.succeed({}), quiet),
    ).pipe(
      Stream.map(([, state]) => pendingLocalApproval(state)),
      Stream.changesWith(
        (left, right) =>
          Option.isNone(left) === Option.isNone(right) &&
          (Option.isNone(left) ||
            Option.isNone(right) ||
            (left.value.environmentId === right.value.environmentId &&
              left.value.verificationCode === right.value.verificationCode)),
      ),
      Stream.switchMap((pending) =>
        Option.isSome(pending) ? approveIn(pending.value) : Stream.empty,
      ),
    );
    const atom = input.runtime
      .atom(Stream.runDrain(approvals))
      .pipe(Atom.withLabel(`fwai-local-device-approver:${localEnvironmentId}`));
    return input.registry.mount(atom);
  };
}
