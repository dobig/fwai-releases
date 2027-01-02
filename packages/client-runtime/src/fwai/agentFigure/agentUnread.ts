// fwai: whether fwai Bot has something for the user, and when that is news: a reply they have not
// seen, by the app's own rule for a thread (`hasUnseenCompletion`), whose watermark every device
// shares, or a colleague's request that waits for their decision.
import type { AgentRequest, EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { threadKey } from "../../state/entities.ts";
import { requestsAwaitingDecision } from "../../sharing/personalAgent.ts";
import type { EnvironmentThreadShell } from "../../state/models.ts";
import type { EnvironmentShellStatus } from "../../state/shell.ts";
import { hasUnseenCompletion, type ThreadUnseenCompletionInput } from "../../state/threadStatus.ts";

const NEVER_SEEN = "1970-01-01T00:00:00.000Z";

interface FollowedReply {
  readonly unread: boolean;
  /** The unseen reply that came while the app was open, a new number for each; else 0. */
  readonly arrival: number;
  readonly window: string;
  /** The window's last reply. The run after it, or one that said nothing, does not make it seen. */
  readonly reply: Pick<ThreadUnseenCompletionInput, "latestRun" | "source"> | null;
  /** The computer has answered since the app opened: what was there by then is no news. */
  readonly caughtUp: boolean;
}

type WindowShell = Pick<ThreadUnseenCompletionInput, "latestRun" | "lastVisitedAt"> & {
  readonly source?:
    | Pick<EnvironmentThreadShell["source"], "latestRunQuiet" | "fwaiAgentReplyAt">
    | undefined;
};

/** The window's last reply, if its latest run is one or the server names one before it. */
function replyOf({ latestRun, source }: WindowShell): FollowedReply["reply"] {
  const at = source?.fwaiAgentReplyAt;
  if (at != null && latestRun !== null) {
    return {
      latestRun: { ...latestRun, status: "completed", completedAt: DateTime.formatIso(at) },
    };
  }
  const own = { latestRun, source };
  return hasUnseenCompletion({ ...own, lastVisitedAt: NEVER_SEEN }) ? own : null;
}

/**
 * The shell a visit tracker reads, its latest run ending at the window's last reply when that is
 * newer: a reply the next run hides is still unseen, so seeing it is not held back like streaming.
 */
export function withAgentReply<
  Shell extends {
    readonly latestRun: { readonly completedAt: string | null } | null;
    readonly source?: { readonly fwaiAgentReplyAt?: DateTime.Utc | null | undefined } | undefined;
  },
>(shell: Shell): Shell {
  const at = shell.source?.fwaiAgentReplyAt;
  const { latestRun } = shell;
  if (at == null || latestRun === null) return shell;
  const completedAt = DateTime.formatIso(at);
  if (
    latestRun.completedAt !== null &&
    Date.parse(latestRun.completedAt) >= Date.parse(completedAt)
  )
    return shell;
  return { ...shell, latestRun: { ...latestRun, completedAt } };
}

const repliedAt = (reply: FollowedReply["reply"]) =>
  Date.parse(reply?.latestRun?.completedAt ?? NEVER_SEEN);

function followAgentWindow(
  before: FollowedReply | null,
  now: {
    readonly window: string;
    readonly shell: WindowShell | null;
    readonly live: boolean;
  },
  nextArrival: () => number,
): FollowedReply {
  const same = before?.window === now.window ? before : null;
  const { live, shell, window } = now;
  if (shell === null) {
    return {
      window,
      reply: same?.reply ?? null,
      caughtUp: same?.caughtUp ?? false,
      unread: false,
      arrival: 0,
    };
  }
  // An older server names no reply, which leaves the ones seen here that a run after them hides.
  const reply =
    replyOf(shell) ?? (shell.source?.fwaiAgentReplyAt === undefined ? same?.reply : null) ?? null;
  const unread =
    reply !== null && hasUnseenCompletion({ ...reply, lastVisitedAt: shell.lastVisitedAt });
  const news = unread && same?.caughtUp === true && repliedAt(reply) > repliedAt(same.reply);
  return {
    window,
    reply,
    caughtUp: live || same?.caughtUp === true,
    unread,
    arrival: news ? nextArrival() : unread ? (same?.arrival ?? 0) : 0,
  };
}

interface FollowedRequests {
  readonly known: ReadonlySet<string>;
  /** The newest request that came while the app was open and still waits. */
  readonly latest: { readonly key: string; readonly arrival: number } | null;
}

/** A request waits a second time once its work is done and the answer needs a decision. */
const requestKey = ({ id, proposal, status }: AgentRequest) =>
  status === "accepted" ? `${id}:${proposal?.proposedAt ?? ""}` : id;

function followRequests(
  before: FollowedRequests | null,
  waiting: ReadonlyArray<AgentRequest>,
  nextArrival: () => number,
): FollowedRequests {
  const keys = waiting.map(requestKey);
  const fresh = before === null ? undefined : keys.find((key) => !before.known.has(key));
  const latest = before?.latest ?? null;
  return {
    known: new Set([...(before?.known ?? []), ...keys]),
    latest:
      fresh !== undefined
        ? { key: fresh, arrival: nextArrival() }
        : latest !== null && keys.includes(latest.key)
          ? latest
          : null,
  };
}

export interface AgentUnread {
  /** A reply the user has not seen. */
  readonly unread: boolean;
  /** How many requests wait for the user's decision. */
  readonly waiting: number;
  /** What came last while the app was open and still stands, a new number for each; else 0. */
  readonly arrival: number;
}

interface Followed extends AgentUnread {
  readonly reply: FollowedReply | null;
  readonly requests: FollowedRequests | null;
  /** How many came since the app opened. */
  readonly arrivals: number;
}

export function createAgentUnreadAtoms(input: {
  /** What the relay says of the agent; not `loaded` until it has answered. */
  readonly agentStateAtom: Atom.Atom<{
    readonly agent: ScopedThreadRef | null;
    readonly inbox: ReadonlyArray<AgentRequest>;
    readonly loaded: boolean;
  }>;
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
  readonly shellStatusAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellStatus>;
}) {
  const followedAtom = Atom.make((get): Followed => {
    const before = Option.getOrNull(get.self<Followed>());
    let arrivals = before?.arrivals ?? 0;
    const nextArrival = () => (arrivals += 1);
    const { agent, inbox, loaded } = get(input.agentStateAtom);
    const waiting = requestsAwaitingDecision(inbox);
    const requests = loaded ? followRequests(before?.requests ?? null, waiting, nextArrival) : null;
    if (agent === null) {
      return { reply: null, requests, arrivals, unread: false, waiting: 0, arrival: 0 };
    }
    const reply = followAgentWindow(
      before?.reply ?? null,
      {
        window: threadKey(agent),
        shell: get(input.threadShellAtom(agent)),
        live: get(input.shellStatusAtom(agent.environmentId)) === "live",
      },
      nextArrival,
    );
    return {
      reply,
      requests,
      arrivals,
      unread: reply.unread,
      waiting: waiting.length,
      arrival: Math.max(reply.arrival, requests?.latest?.arrival ?? 0),
    };
  }).pipe(Atom.keepAlive, Atom.withLabel("fwai-agent-followed"));
  /** Apart from what it is followed by, which every streamed word of a reply makes anew. */
  const unreadAtom = Atom.make((get): AgentUnread => get(followedAtom)).pipe(
    Atom.withEquality<AgentUnread>(
      (left, right) =>
        left.unread === right.unread &&
        left.waiting === right.waiting &&
        left.arrival === right.arrival,
    ),
    Atom.withLabel("fwai-agent-unread"),
  );
  /** The last arrival the user has been shown. */
  const shownArrivalAtom = Atom.make(0).pipe(
    Atom.keepAlive,
    Atom.withLabel("fwai-agent-arrival-shown"),
  );
  return {
    unreadAtom,
    shownArrivalAtom,
    /** The arrival to show now, or 0. */
    arrivingAtom: Atom.make((get) => {
      const { arrival } = get(unreadAtom);
      return arrival > get(shownArrivalAtom) ? arrival : 0;
    }).pipe(Atom.withLabel("fwai-agent-arriving")),
  };
}
