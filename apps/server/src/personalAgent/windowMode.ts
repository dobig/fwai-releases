// fwai: the personal agent's window always runs in full access, or the administrator's lower limit.
// The server alone sets that mode; every other command that names one leaves the window as it is.
import type { RuntimeMode, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import { narrowerRuntimeMode } from "../orchestration-v2/fwai/fwaiRuntimePolicy.ts";
import { isAgentWindowThreadId } from "./personalAgentPolicy.ts";

interface ManagedLimit {
  readonly limits?: { readonly maxRuntimeMode?: RuntimeMode | undefined } | undefined;
}

export const windowMode = (managedPolicy: ManagedLimit | undefined): RuntimeMode =>
  narrowerRuntimeMode("full-access", managedPolicy?.limits?.maxRuntimeMode);

/** The service's own commands, known by identity: nothing a client sends can be one. */
const ownCommands = new WeakSet<object>();

export const asOwnWindowModeCommand = <Command extends object>(command: Command): Command => {
  ownCommands.add(command);
  return command;
};

/**
 * `dispatch`, with the mode of a window's `thread.runtime-mode.set` rewritten: to the window's mode
 * for the service's own command, to the mode it already has for any other. Rewritten, not refused:
 * released clients send one before a message and drop the message when it fails. One at a time, so
 * a command that read the old mode cannot land after the service changed it.
 */
export const makeFixedWindowMode = (deps: {
  readonly managedPolicy: ManagedLimit | undefined;
  readonly storedMode: (threadId: ThreadId) => Effect.Effect<RuntimeMode | undefined>;
}) => {
  const target = windowMode(deps.managedPolicy);
  const writes = Semaphore.makeUnsafe(1);
  return <Command extends { readonly type: string }, A, E, R>(
    dispatch: (command: Command) => Effect.Effect<A, E, R>,
  ) =>
    (command: Command): Effect.Effect<A, E, R> => {
      if (
        command.type !== "thread.runtime-mode.set" ||
        !("threadId" in command) ||
        typeof command.threadId !== "string" ||
        !isAgentWindowThreadId(command.threadId)
      ) {
        return dispatch(command);
      }
      const threadId = command.threadId as ThreadId;
      return writes.withPermits(1)(
        Effect.gen(function* () {
          if (ownCommands.has(command)) return yield* dispatch({ ...command, runtimeMode: target });
          const stored = yield* deps.storedMode(threadId);
          // No such thread: the dispatch says so.
          if (stored === undefined) return yield* dispatch(command);
          return yield* dispatch({ ...command, runtimeMode: narrowerRuntimeMode(stored, target) });
        }),
      );
    };
};
