// fwai: the computer a thread's next message names as its turn's `localTarget`. The
// thread's composer (or a new thread's draft) sets it while it shows; every send path reads it
// here, so none of them carries it, and a message queued while the composer is gone still goes
// to the last pick.
import {
  CommandId,
  type EnvironmentId,
  type FwaiLocalDeviceId,
  type OrchestrationV2Command,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as EnvironmentSupervisor from "../connection/supervisor.ts";

export interface FwaiLocalTargetSelection {
  readonly deviceId: FwaiLocalDeviceId;
  /** The computer the thread remembers now; a send that names another one updates it. */
  readonly remembered: FwaiLocalDeviceId | null;
}

const selections = new Map<string, FwaiLocalTargetSelection>();
const key = (environmentId: EnvironmentId, threadId: ThreadId) =>
  `${environmentId}\u0000${threadId}`;

/** Null forgets it: the thread is not a cloud one, or no computer can run its commands. */
export function setFwaiLocalTarget(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  selection: FwaiLocalTargetSelection | null,
): void {
  if (selection === null) selections.delete(key(environmentId, threadId));
  else selections.set(key(environmentId, threadId), selection);
}

/** The thread's current pick, so a composer that mounts after the draft's keeps it. */
export function fwaiLocalTargetFor(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): FwaiLocalTargetSelection | null {
  return selections.get(key(environmentId, threadId)) ?? null;
}

type Dispatch<A, E, R> = (command: OrchestrationV2Command) => Effect.Effect<A, E, R>;

/** Makes the thread remember the picked computer; a failure leaves the message's own target. */
const remember = <A, E, R>(
  threadId: ThreadId,
  commandId: CommandId,
  selection: FwaiLocalTargetSelection,
  dispatch: Dispatch<A, E, R>,
) =>
  selection.deviceId === selection.remembered
    ? Effect.void
    : dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(`${commandId}:fwai-local-target`),
        threadId,
        fwaiLocalTarget: selection.deviceId,
      }).pipe(
        Effect.asVoid,
        Effect.catchCause((cause) =>
          Effect.logWarning("could not remember the thread's computer", { cause }),
        ),
      );

/** Sends a message with the thread's picked computer, if it has one. */
export const dispatchWithLocalTarget = Effect.fn("FwaiLocalTarget.dispatchWithLocalTarget")(
  function* <A, E, R>(
    command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
    dispatch: Dispatch<A, E, R>,
  ) {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const selection = fwaiLocalTargetFor(supervisor.target.environmentId, command.threadId);
    if (selection === null) return yield* dispatch(command);
    yield* remember(command.threadId, command.commandId, selection, dispatch);
    return yield* dispatch({ ...command, localTarget: selection.deviceId });
  },
);

/**
 * A launch's first message names the picked computer; the server runs that turn on it and the
 * new thread remembers it, so the launch needs no metadata update of its own.
 */
export const launchLocalTarget = Effect.fn("FwaiLocalTarget.launchLocalTarget")(function* (
  threadId: ThreadId,
) {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const selection = fwaiLocalTargetFor(supervisor.target.environmentId, threadId);
  return selection === null ? {} : { localTarget: selection.deviceId };
});
