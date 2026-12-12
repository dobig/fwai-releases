// fwai: the owner's environment side of group AIs.
import { type EnvironmentId, type FwaiChatBotsState, WS_METHODS } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import { subscribe } from "../rpc/client.ts";
import * as RelayChat from "../relay/chat.ts";
import type { FwaiAccountSession } from "../account/fwaiAccountSession.ts";
import {
  createFwaiAccountIdAtom,
  createGroupBotMemory,
  forgetOnAccountChange,
  type GroupBotThreadIds,
} from "./fwaiGroupBotMemory.ts";
import { createFwaiGroupBotKeysAtom, groupBotThreadIds } from "./fwaiGroupBotThreads.ts";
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
  };
}

/**
 * Each environment's group AIs, re-read on `trigger`, the account, a push or `bump`, never on a
 * timer. Messages count as on by the relay's answer, else the switch's cache in `storage`, and,
 * while the stored account still loads (nothing shown yet), when the last run remembered threads.
 */
export function createFwaiChatBotsStateAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
  trigger: Atom.Atom<unknown>,
  gate: {
    readonly preferencesAtom: Atom.Atom<
      Pick<RelayChat.RelayChatPreferencesState, "accountId" | "enabled">
    >;
    /** The app's account session; null without account features. */
    readonly session: () => FwaiAccountSession | null;
    /** Synchronous storage: the switch's cache (`ChatPreferencesCache`) and the remembered ids. */
    readonly storage: RelayChat.ChatPreferencesStorage;
    readonly isSharedEnvironmentAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  },
) {
  const memory = createGroupBotMemory(gate.storage);
  // Signing out or into another account forgets the ids, whether or not a list is mounted.
  forgetOnAccountChange(gate.session(), memory);
  const accountIdAtom = createFwaiAccountIdAtom(gate.session);
  const rememberedRecordAtom = Atom.make((get) => {
    const account = get(accountIdAtom);
    const record = memory.load();
    if (account === undefined) return record;
    return record !== null && record.accountId === account ? record : null;
  }).pipe(Atom.withLabel("fwai-group-bots-remembered"));
  const enabledAtom = Atom.make((get) => {
    const account = get(accountIdAtom);
    if (account === null) return false;
    if (account === undefined) return get(rememberedRecordAtom) !== null;
    const preferences = get(gate.preferencesAtom);
    const enabled =
      preferences.accountId === account
        ? preferences.enabled
        : RelayChat.cachedChatEnabled(gate.storage, account) === true;
    if (!enabled) memory.clear();
    return enabled;
  }).pipe(Atom.withLabel("fwai-group-bots-enabled"));
  const rememberedAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get): GroupBotThreadIds | null =>
        get(rememberedRecordAtom)?.environments[environmentId] ?? null,
    ),
  );
  const own = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) =>
        get(accountIdAtom) !== null &&
        get(enabledAtom) &&
        !get(gate.isSharedEnvironmentAtom(environmentId)),
    ),
  );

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
      !get(own(environmentId))
        ? 0
        : Option.getOrElse(AsyncResult.value(get(changes({ environmentId, input: {} }))), () => 0),
    ),
  );
  const refreshKey = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => [
      get(trigger),
      get(accountIdAtom),
      get(version(environmentId)),
      get(pushed(environmentId)),
    ]),
  );
  /** The account each environment's latest answer arrived under. */
  const answeredFor = new Map<EnvironmentId, string | null | undefined>();
  const query = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:server:chat-bots:state",
    tag: WS_METHODS.chatBotsState,
    refreshTrigger: ({ environmentId }) => refreshKey(environmentId),
    onAnswer: ({ environmentId }, value, registry) =>
      Effect.sync(() => {
        const account = registry.get(accountIdAtom);
        answeredFor.set(environmentId, account);
        if (typeof account === "string" && registry.get(own(environmentId))) {
          memory.remember(account, environmentId, groupBotThreadIds(value));
        }
      }),
  });
  const keptAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): KeptChatBotsState | null => {
      if (!get(own(environmentId))) return null;
      const account = get(accountIdAtom);
      const result = get(query({ environmentId, input: {} }));
      const value = AsyncResult.value(result);
      if (Option.isSome(value) && answeredFor.get(environmentId) === account) {
        return { account, state: value.value };
      }
      // A refresh that waits, fails or still shows another account's answer keeps the last one.
      const previous = Option.getOrNull(get.self<KeptChatBotsState | null>());
      return previous?.account === account ? previous : null;
    }),
  );
  const stateAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(keptAtom(environmentId))?.state ?? null),
  );
  return {
    /** The last answer for the signed-in account while messages are on; null otherwise. */
    stateAtom,
    /** Bump after a change made here, so the state is read again at once. */
    versionAtom: version,
    /** Group AI thread keys, keyed by `groupBotEnvironmentsKey(threads)`. */
    groupBotKeysAtom: createFwaiGroupBotKeysAtom({
      enabledAtom,
      isSharedEnvironmentAtom: gate.isSharedEnvironmentAtom,
      stateAtom,
      rememberedAtom,
    }),
  };
}

interface KeptChatBotsState {
  readonly account: string | null | undefined;
  readonly state: FwaiChatBotsState;
}
