// fwai: what fwai Bot's tasks wait on the user for, as each thread above them shows it.
import type { FwaiJobAsk, FwaiJobId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { msg, type M } from "gt-i18n";

import { isPersonalAgentWindowThreadId } from "../personalAgentThreads.ts";

/** Those a thread shows: of everything below it, by the lineage the server has on record. */
export const asksUnder = (
  asks: ReadonlyArray<FwaiJobAsk>,
  threadId: ThreadId,
): ReadonlyArray<FwaiJobAsk> => asks.filter(({ above }) => above.includes(threadId));

/** Those of a job but its questions, which the job's details ask in their own way. */
export const asksOfJob = (
  asks: ReadonlyArray<FwaiJobAsk>,
  job: FwaiJobId,
): ReadonlyArray<FwaiJobAsk> =>
  asks.filter((ask) => ask.job === job && ask.what.kind !== "question");

interface Lineage {
  readonly lineage: {
    readonly parentThreadId: ThreadId | null;
    readonly relationshipToParent: string | null;
  };
}

/** Whether tasks alone lead from `threadId` up to a thread that `matches`. */
const isTaskOf = (
  shellOf: (threadId: ThreadId) => Lineage | null,
  threadId: ThreadId,
  matches: (threadId: ThreadId) => boolean,
): boolean => {
  const seen = new Set<ThreadId>();
  let id = threadId;
  while (!seen.has(id)) {
    seen.add(id);
    const lineage = shellOf(id)?.lineage;
    if (lineage == null || lineage.parentThreadId === null) return false;
    if (lineage.relationshipToParent !== "subagent") return false;
    if (matches(lineage.parentThreadId)) return true;
    id = lineage.parentThreadId;
  }
  return false;
};

/**
 * The children in `asking` whose requests the server's list speaks for in this thread: it alone
 * knows which of them an agent above is still to answer. Side chats and tasks on other computers
 * are not among them.
 */
export function childrenInList(input: {
  readonly parent: ScopedThreadRef;
  readonly asking: ReadonlyArray<
    Pick<ScopedThreadRef, "environmentId"> & { readonly id: ThreadId }
  >;
  readonly asks: ReadonlyArray<FwaiJobAsk>;
  readonly shellOf: (threadId: ThreadId) => Lineage | null;
}): ReadonlyArray<ThreadId> {
  const { asking, asks, parent, shellOf } = input;
  const listed = new Set(asksUnder(asks, parent.threadId).map(({ threadId }) => threadId));
  const inFamily =
    isPersonalAgentWindowThreadId(parent.threadId) ||
    isTaskOf(shellOf, parent.threadId, isPersonalAgentWindowThreadId);
  return asking.flatMap(({ environmentId, id }) =>
    environmentId === parent.environmentId &&
    (listed.has(id) || (inFamily && isTaskOf(shellOf, id, (above) => above === parent.threadId)))
      ? [id]
      : [],
  );
}

/**
 * What is there to see: those that wait. One that ended is gone without a word, unless what the user
 * has just sent from here came too late (`refused`): then its place says so.
 */
export const asksInView = <Placed>(
  asks: ReadonlyArray<Placed>,
  askOf: (placed: Placed) => FwaiJobAsk,
  refused: ReadonlySet<string>,
): ReadonlyArray<Placed> =>
  asks.filter((placed) => {
    const { ended, id } = askOf(placed);
    return ended === undefined || refused.has(id);
  });

/** Where the user's answer was not used, since the request had ended (`asksInView`). */
export const askLateText = (
  { title }: Pick<FwaiJobAsk, "title">,
  ended: NonNullable<FwaiJobAsk["ended"]>,
  m: M,
): string =>
  ended.as === "closed" || ended.as === "expired"
    ? m(msg`“${{ title }}”: this request had already ended. What you sent was not used.`)
    : m(msg`“${{ title }}”: already handled somewhere else. What you sent was not used.`);
export const ASK_LATE_CLOSE = msg({ context: "verb, button that closes a notice" })`Got it`;

/** Who asks, over a card that does not say so itself. */
export const askFrom = ({ title }: Pick<FwaiJobAsk, "title">, m: M): string =>
  m(msg({ context: "over a card that asks for a password or code" })`Request from ${{ title }}`);

/** The task the user knows, over a card of one further down. */
export const askTask = ({ task }: Pick<FwaiJobAsk, "task">, m: M): string | null =>
  task === undefined ? null : m(msg`Part of the task ${{ task }}`);
