// fwai: the personal agent's threads that thread lists leave out, by id, so it holds with the agent
// off or on another computer: its window, opened from its own row, and colleagues' requests, opened
// from their card. Approved work (`personal-agent-work-`) and the window's tasks stay listed.
import { ThreadId } from "@t3tools/contracts";

const REQUEST_THREAD_PREFIX = "personal-agent-req-";

export const isPersonalAgentRequestThreadId = (threadId: string): boolean =>
  threadId.startsWith(REQUEST_THREAD_PREFIX);

export const personalAgentRequestThreadId = (requestId: string): ThreadId =>
  ThreadId.make(`${REQUEST_THREAD_PREFIX}${requestId}`);

const WINDOW_THREAD_ID =
  /^personal-agent-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** The agent's window, named so by the server: known by its id while the agent is off, too. */
export const isPersonalAgentWindowThreadId = (threadId: string): boolean =>
  WINDOW_THREAD_ID.test(threadId);

/** The window and its colleague requests, never shared, linked or listed with other threads. */
export const isPersonalAgentOwnThreadId = (threadId: string): boolean =>
  isPersonalAgentRequestThreadId(threadId) || isPersonalAgentWindowThreadId(threadId);

/** A thread list's rows, the same array when none is the agent's own. */
export function withoutPersonalAgentThreads<T extends { readonly id: string }>(
  threads: ReadonlyArray<T>,
): ReadonlyArray<T> {
  const listed = (thread: T) => !isPersonalAgentOwnThreadId(thread.id);
  return threads.every(listed) ? threads : threads.filter(listed);
}
