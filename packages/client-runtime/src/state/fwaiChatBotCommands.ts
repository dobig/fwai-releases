// fwai: the owner's environment side of group AIs.
import { type EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import { subscribe } from "../rpc/client.ts";
import { createFwaiGroupBotKeysAtom } from "./fwaiGroupBotThreads.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentSubscriptionAtomFamily,
} from "./runtime.ts";

/** Spread into the server atoms: binding and unbinding need the environment's access grant. */
export function createFwaiChatBotCommands<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  return {
    bindChatBot: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:chat-bots:bind",
      tag: WS_METHODS.chatBotsBind,
    }),
    unbindChatBot: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:chat-bots:unbind",
      tag: WS_METHODS.chatBotsUnbind,
    }),
    /** For the AI's owner: the thread a group request ran in; an older server has none. */
    chatBotDeliveryThread: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:chat-bots:delivery-thread",
      tag: WS_METHODS.chatBotsDeliveryThread,
    }),
    /** For the environment's owner: the most any group AI there may do (its machine ceiling). */
    chatBotMachineCeiling: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:chat-bots:machine-ceiling",
      tag: WS_METHODS.chatBotsMachineCeiling,
    }),
    setChatBotMachineCeiling: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:chat-bots:set-machine-ceiling",
      tag: WS_METHODS.chatBotsSetMachineCeiling,
    }),
    /** "Only this once" past the ceiling, for one permission card's continuations. */
    allowChatBotOnce: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:chat-bots:allow-once",
      tag: WS_METHODS.chatBotsAllowOnce,
    }),
  };
}

/**
 * Each environment's group AIs and whether fwai Connect lets it take one. Read again whenever
 * `trigger` changes (the account's groups), when the environment pushes a change (its own
 * environments, while messages are on) and after `bump`, never on a timer.
 */
export function createFwaiChatBotsStateAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
  trigger: Atom.Atom<unknown>,
  gate: {
    readonly enabledAtom: Atom.Atom<boolean>;
    readonly isSharedEnvironmentAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  },
) {
  const version = Atom.family((_environmentId: EnvironmentId) => Atom.make(0).pipe(Atom.keepAlive));
  // An older server has no such stream: it parks, and a new session asks again.
  const changes = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "environment-data:server:chat-bots:changes",
    subscribe: (input: Record<string, never>) =>
      subscribe(WS_METHODS.chatBotsSubscribe, input, {
        onDefect: () => Effect.void,
        onExpectedFailure: () => Effect.void,
      }),
  });
  const pushed = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      !get(gate.enabledAtom) || get(gate.isSharedEnvironmentAtom(environmentId))
        ? 0
        : Option.getOrElse(AsyncResult.value(get(changes({ environmentId, input: {} }))), () => 0),
    ),
  );
  const refreshKey = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => [get(trigger), get(version(environmentId)), get(pushed(environmentId))]),
  );
  const query = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:server:chat-bots:state",
    tag: WS_METHODS.chatBotsState,
    refreshTrigger: ({ environmentId }) => refreshKey(environmentId),
  });
  const stateAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      Option.getOrNull(AsyncResult.value(get(query({ environmentId, input: {} })))),
    ),
  );
  return {
    /** Null until the environment answers, or while it cannot. */
    stateAtom,
    /** Bump after a change made here, so the state is read again at once. */
    versionAtom: version,
    /** Group AI thread keys, keyed by `groupBotEnvironmentsKey(threads)`. */
    groupBotKeysAtom: createFwaiGroupBotKeysAtom({ ...gate, stateAtom }),
  };
}
