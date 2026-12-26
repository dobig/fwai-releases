// fwai: the personal agent's threads that thread lists leave out. Colleague
// requests run in hidden per-request threads, opened only from their request card; approved work
// runs in `personal-agent-work-` threads, which stay listed.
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

/** The list without request threads; the same array when it holds none. */
export function withoutPersonalAgentRequestThreads<T extends { readonly id: string }>(
  threads: ReadonlyArray<T>,
): ReadonlyArray<T> {
  const listed = (thread: T) => !isPersonalAgentRequestThreadId(thread.id);
  return threads.every(listed) ? threads : threads.filter(listed);
}

interface ListedThread {
  readonly id: string;
  readonly environmentId: string;
}

/**
 * A thread list's rows: the agent's own window has its row above the list, and request threads
 * are left out.
 */
export function withoutPersonalAgentThreads<T extends ListedThread>(
  threads: ReadonlyArray<T>,
  agent: { readonly threadId: string; readonly environmentId: string } | null,
): ReadonlyArray<T> {
  const listed = (thread: T) =>
    !isPersonalAgentRequestThreadId(thread.id) &&
    (agent === null ||
      thread.id !== agent.threadId ||
      thread.environmentId !== agent.environmentId);
  return threads.every(listed) ? threads : threads.filter(listed);
}
