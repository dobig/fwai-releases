import type { AgentDecision, EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom } from "effect/reactivity";

import { isPersonalAgentWindowThreadId } from "../fwai/personalAgentThreads.ts";
import * as RelayPersonalAgent from "../relay/personalAgent.ts";
import { parseThreadKey, threadKey } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { createRuntimeCommand } from "./runtime.ts";
import type { PendingThreadRequests, ThreadPendingUserInput } from "./threadRequests.ts";

/** Personal agent inbox and requests (#22), shared by web and mobile. */
export function createPersonalAgentAtoms<R, E>(
  runtime: Atom.AtomRuntime<RelayPersonalAgent.RelayPersonalAgent | R, E>,
) {
  const stateAtom = runtime.atom(
    Stream.unwrap(
      RelayPersonalAgent.RelayPersonalAgent.pipe(
        Effect.map((service) => SubscriptionRef.changes(service.state)),
      ),
    ),
    { initialValue: RelayPersonalAgent.EMPTY_RELAY_PERSONAL_AGENT_STATE },
  );
  const stateValueAtom = Atom.make((get) =>
    Option.getOrElse(
      AsyncResult.value(get(stateAtom)),
      () => RelayPersonalAgent.EMPTY_RELAY_PERSONAL_AGENT_STATE,
    ),
  ).pipe(Atom.withLabel("personal-agent-state"));
  const withService = <A, Err>(
    run: (service: RelayPersonalAgent.RelayPersonalAgent["Service"]) => Effect.Effect<A, Err>,
  ) => RelayPersonalAgent.RelayPersonalAgent.pipe(Effect.flatMap(run));

  return {
    stateAtom,
    stateValueAtom,
    refresh: createRuntimeCommand(runtime, {
      label: "personal-agent:refresh",
      concurrency: { mode: "singleFlight", key: () => "refresh" },
      execute: (_input: void) => withService((service) => service.refresh),
    }),
    refreshOnForeground: createRuntimeCommand(runtime, {
      label: "personal-agent:refresh-on-foreground",
      concurrency: { mode: "singleFlight", key: () => "refresh-on-foreground" },
      execute: (_input: void) => withService((service) => service.refreshOnForeground),
    }),
    decide: createRuntimeCommand(runtime, {
      label: "personal-agent:decide",
      concurrency: { mode: "serial", key: (input) => input.requestId },
      execute: (input: { readonly requestId: string; readonly decision: AgentDecision }) =>
        withService((service) => service.decide(input)),
    }),
    cancel: createRuntimeCommand(runtime, {
      label: "personal-agent:cancel",
      execute: (requestId: string) => withService((service) => service.cancel(requestId)),
    }),
    setBlocked: createRuntimeCommand(runtime, {
      label: "personal-agent:set-blocked",
      execute: (input: { readonly accountId: string; readonly blocked: boolean }) =>
        withService((service) => service.setBlocked(input)),
    }),
    disable: createRuntimeCommand(runtime, {
      label: "personal-agent:disable",
      execute: (_input: void) => withService((service) => service.disable),
    }),
    availability: createRuntimeCommand(runtime, {
      label: "personal-agent:availability",
      execute: (accountIds: ReadonlyArray<string>) =>
        withService((service) => service.availability(accountIds)),
    }),
  };
}

export interface PersonalAgentChildQuestion {
  readonly thread: ScopedThreadRef;
  readonly title: string;
  readonly userInput: ThreadPendingUserInput;
}

/**
 * The questions the personal agent's tasks ask, for its own windows only, the agent on or off:
 * tasks started before it was turned off still ask there. It reads the
 * children `createChildThreadApprovalsAtom` reads, and loads details only for those asking.
 */
export function createPersonalAgentChildQuestionsAtom(input: {
  /** False for an environment somebody shared, whose agent is not this person's. */
  readonly isOwnEnvironmentAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  readonly childThreadInputsAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly pendingRequestsAtom: (ref: ScopedThreadRef) => Atom.Atom<PendingThreadRequests | null>;
}) {
  const family = Atom.family((key: string) => {
    let previous: ReadonlyArray<PersonalAgentChildQuestion> = [];
    const window = parseThreadKey(key);
    return Atom.make((get) => {
      const next =
        !isPersonalAgentWindowThreadId(window.threadId) ||
        !get(input.isOwnEnvironmentAtom(window.environmentId))
          ? []
          : get(input.childThreadInputsAtom(window)).flatMap((child) => {
              if (!child.hasPendingUserInput) return [];
              const thread = { environmentId: child.environmentId, threadId: child.id };
              return (get(input.pendingRequestsAtom(thread))?.userInputs ?? []).map(
                (userInput) => ({ thread, title: child.title, userInput }),
              );
            });
      if (
        next.length === previous.length &&
        next.every((entry, index) => {
          const old = previous[index]!;
          return (
            old.userInput === entry.userInput &&
            old.title === entry.title &&
            threadKey(old.thread) === threadKey(entry.thread)
          );
        })
      )
        return previous;
      previous = next;
      return next;
    });
  });
  const empty = Atom.make<ReadonlyArray<PersonalAgentChildQuestion>>([]);
  return (ref: ScopedThreadRef | null) => (ref === null ? empty : family(threadKey(ref)));
}
