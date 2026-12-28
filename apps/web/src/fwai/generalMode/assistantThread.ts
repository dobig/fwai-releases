import { useAtomValue } from "@effect/atom-react";
import { isPersonalAgentWindowThreadId } from "@t3tools/client-runtime/fwai/personal-agent-threads";
import { shownAgentWindowTitle } from "@t3tools/client-runtime/fwai/agent-names";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { useMessages } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { isSharedEnvironmentAtom } from "../../state/sharing";
import { shownThreadTitle } from "../storedNames";

interface NamedThread {
  readonly id: ThreadId;
  readonly title: string;
}

/**
 * Colleague requests show only beside the person's own assistant's thread, on or off: answers to
 * what they asked are read there.
 */
export function useShowsAgentRequests(threadRef: ScopedThreadRef | null): boolean {
  const shared = useAtomValue(
    isSharedEnvironmentAtom(threadRef?.environmentId ?? ("" as EnvironmentId)),
  );
  return threadRef !== null && !shared && isPersonalAgentWindowThreadId(threadRef.threadId);
}

export function useAssistantThreadTitle(threadRef: ScopedThreadRef | null) {
  const m = useMessages();
  return (title: string) =>
    threadRef === null
      ? shownThreadTitle(title, m)
      : assistantThreadTitle({ id: threadRef.threadId, title }, m);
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
  m: MessageResolver,
): string {
  return shownThreadTitle(shownAgentWindowTitle(thread), m);
}

/** Threads for a list that only shows and searches titles, the assistant's under its shown name. */
export function useNameThreads() {
  const m = useMessages();
  return <Thread extends NamedThread>(threads: ReadonlyArray<Thread>): ReadonlyArray<Thread> =>
    threads.map((thread) =>
      isPersonalAgentWindowThreadId(thread.id)
        ? { ...thread, title: assistantThreadTitle(thread, m) }
        : thread,
    );
}

/** The same title outside React. */
export function readAssistantThreadTitle(
  thread: { readonly id: string; readonly title: string },
  m: MessageResolver,
): string {
  return assistantThreadTitle(thread, m);
}
