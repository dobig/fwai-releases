import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isPersonalAgentWindowThreadId } from "@t3tools/client-runtime/fwai/personal-agent-threads";
import type { ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { msg, useMessages } from "gt-react";
import { Atom } from "effect/reactivity";

import type { MessageResolver } from "../../i18n/messages";
import { personalAgent } from "../../state/personalAgent";
import { shownThreadTitle } from "../storedNames";
import { readProfessionalMode, useProfessionalMode } from "./professionalMode";

/** The title the server gives the assistant's thread; one the owner chose is kept. */
const STORED_TITLE = "Personal agent";

interface NamedThread {
  readonly id: ThreadId;
  readonly title: string;
}

const agentThreadKeyAtom = Atom.make((get) => {
  const agent = get(personalAgent.stateValueAtom).agent;
  return agent === null
    ? null
    : scopedThreadKey(scopeThreadRef(agent.environmentId, agent.threadId));
}).pipe(Atom.withLabel("fwai-assistant-thread-key"));

const isAssistantThreadAtom = Atom.family((threadKey: string) =>
  Atom.make((get) => get(agentThreadKeyAtom) === threadKey),
);

/** In general mode, whether this thread is the personal assistant's. */
function useIsAssistantThread(threadRef: ScopedThreadRef | null): boolean {
  const professional = useProfessionalMode();
  const isAgent = useIsAgentThread(threadRef);
  return !professional && isAgent;
}

function useIsAgentThread(threadRef: ScopedThreadRef | null): boolean {
  return useAtomValue(isAssistantThreadAtom(threadRef === null ? "" : scopedThreadKey(threadRef)));
}

/** Colleague requests show beside every thread in professional mode, else only the assistant's. */
export function useShowsAgentRequests(threadRef: ScopedThreadRef | null): boolean {
  const professional = useProfessionalMode();
  const isAssistant = useIsAssistantThread(threadRef);
  return professional || isAssistant;
}

export function useAssistantThreadTitle(threadRef: ScopedThreadRef | null) {
  const professional = useProfessionalMode();
  const m = useMessages();
  return (title: string) =>
    threadRef === null
      ? shownThreadTitle(title, m)
      : assistantThreadTitle({ id: threadRef.threadId, title }, professional, m);
}

/** A thread under its shown name, for a view that only shows it. */
export function useNamedThread<Thread extends { readonly title: string }>(
  threadRef: ScopedThreadRef,
  thread: Thread | null,
): Thread | null {
  const titleOf = useAssistantThreadTitle(threadRef);
  return thread && { ...thread, title: titleOf(thread.title) };
}

/** A thread's shown title: the assistant's window carries its name, whether it is on or off. */
export function assistantThreadTitle(
  thread: { readonly id: string; readonly title: string },
  professionalMode: boolean,
  m: MessageResolver,
): string {
  return thread.title === STORED_TITLE && isPersonalAgentWindowThreadId(thread.id)
    ? m(professionalMode ? msg("Personal agent") : msg("Personal assistant"))
    : shownThreadTitle(thread.title, m);
}

/** Threads for a list that only shows and searches titles, the assistant's under its shown name. */
export function useNameThreads() {
  const professional = useProfessionalMode();
  const m = useMessages();
  return <Thread extends NamedThread>(threads: ReadonlyArray<Thread>): ReadonlyArray<Thread> =>
    threads.map((thread) =>
      isPersonalAgentWindowThreadId(thread.id)
        ? { ...thread, title: assistantThreadTitle(thread, professional, m) }
        : thread,
    );
}

/** The same title outside React. */
export function readAssistantThreadTitle(
  thread: { readonly id: string; readonly title: string },
  m: MessageResolver,
): string {
  return assistantThreadTitle(thread, readProfessionalMode(), m);
}
