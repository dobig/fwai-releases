// fwai: the passwords and codes that tasks fwai Bot's window has running on the user's other
// computers ask for. The window's server knows nothing of them; a client that is connected to both
// does, shows the asking thread's own card above it, and answers it on that computer directly.
import type {
  EnvironmentId,
  FwaiJobAsk,
  FwaiJobAskOutcome,
  OrchestrationV2ThreadProjection,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { agentName, othersHadPart } from "@t3tools/shared/fwaiThreadOwner";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { isPersonalAgentWindowThreadId } from "../fwai/personalAgentThreads.ts";
import { arrayElementsEqual, parseThreadKey, threadKey } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import type { EnvironmentThreadState } from "./threadState.ts";

/** What a thread shows, and the computer it is answered on. */
export interface PlacedAsk {
  readonly environmentId: EnvironmentId;
  readonly ask: FwaiJobAsk;
}

/** As long as the window's server says how one of its own ended. */
const ENDED_SHOWN_MS = 60_000;
const WORKING: ReadonlySet<string> = new Set(["preparing", "starting", "running", "waiting"]);
const WORK_THREAD_PREFIX = "personal-agent-work-";

type Shell = Pick<EnvironmentThreadShell, "id" | "title" | "lineage" | "delegatedFrom">;

/** The threads from `ref` up to the Bot's window; null when none is, or one between is not there. */
const wayUp = (shellOf: (ref: ScopedThreadRef) => Shell | null, ref: ScopedThreadRef) => {
  const way: Array<ScopedThreadRef & { readonly title: string }> = [];
  let at = ref;
  let remote = false;
  while (!isPersonalAgentWindowThreadId(at.threadId)) {
    const shell = shellOf(at);
    const seen = way.some((one) => threadKey(one) === threadKey(at));
    if (shell === null || seen) return null;
    way.push({ ...at, title: shell.title });
    const { lineage, delegatedFrom } = shell;
    if (lineage.relationshipToParent === "subagent" && lineage.parentThreadId !== null) {
      at = { environmentId: at.environmentId, threadId: lineage.parentThreadId };
    } else if (delegatedFrom != null) {
      remote = true;
      at = { environmentId: delegatedFrom.environmentId, threadId: delegatedFrom.threadId };
    } else return null;
  }
  // The server of the window passes up what never leaves its own computer.
  return remote ? { way, window: at } : null;
};

/** Nobody but the owner has or had a part in it, as far back as is known here. */
const isOwnersAlone = ({ data, history }: EnvironmentThreadState): boolean => {
  const projection = Option.getOrNull(data);
  if (projection === null) return false;
  const { thread } = projection;
  return (
    !othersHadPart(projection) &&
    thread.originAgentRequestId === undefined &&
    !thread.id.startsWith(WORK_THREAD_PREFIX) &&
    // Of one that was shared once, the runs that are not loaded may be somebody else's.
    (!history.hasMoreHistory || (thread.shares ?? []).length === 0)
  );
};

const secretsOf = ({ runs, turnItems }: OrchestrationV2ThreadProjection) =>
  turnItems.flatMap((item) => {
    if (item.type !== "secret_request") return [];
    const status = runs.find(({ id }) => id === item.runId)?.status;
    // What a run asked ends with it, also where nothing recorded that.
    const works = status !== undefined && WORKING.has(status);
    const as: FwaiJobAskOutcome | null =
      item.secretStatus === "saved" || item.secretStatus === "declined"
        ? item.secretStatus
        : item.secretStatus === "cancelled" || !works
          ? "closed"
          : null;
    return [{ item, as }];
  });

export function createRemoteAsksAtom(input: {
  /** Whether this build has the feature (`botJobs`). */
  readonly open: boolean;
  /** The user's own computers this client is connected to now. */
  readonly isOwnConnectedEnvironmentAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  readonly childThreadInputsAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<Shell | null>;
  readonly threadStateAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadState>;
  readonly now?: () => number;
}): (ref: ScopedThreadRef) => Atom.Atom<ReadonlyArray<PlacedAsk>> {
  const { now = Date.now } = input;
  const family = Atom.family((key: string) => {
    const parent = parseThreadKey(key);
    /** Those that were shown here, to say how they end: a shell only tells of what waits. */
    const shown = new Map<string, PlacedAsk>();

    const waitingOf = (get: Atom.AtomContext, asker: ScopedThreadRef): ReadonlyArray<PlacedAsk> => {
      const up = wayUp((ref) => get(input.threadShellAtom(ref)), asker);
      if (up === null) return [];
      const { way, window } = up;
      const isOwn = [...way, window].every(({ environmentId }) =>
        get(input.isOwnConnectedEnvironmentAtom(environmentId)),
      );
      if (!isOwn || !way.every((ref) => isOwnersAlone(get(input.threadStateAtom(ref))))) return [];
      const projection = Option.getOrNull(get(input.threadStateAtom(asker)).data);
      const [first, task] = [way[0]!, way.at(-1)!];
      return (projection === null ? [] : secretsOf(projection)).flatMap(({ item, as }) =>
        as !== null
          ? []
          : [
              {
                environmentId: asker.environmentId,
                ask: {
                  id: item.id,
                  threadId: asker.threadId,
                  title: agentName(first.title),
                  ...(first === task ? {} : { task: agentName(task.title) }),
                  above: [...way.slice(1), window].map(({ threadId }): ThreadId => threadId),
                  since: DateTime.toEpochMillis(item.startedAt ?? item.updatedAt),
                  what: { kind: "secret" as const, item },
                },
              },
            ],
      );
    };

    return Atom.make((get) => {
      if (!input.open) return [];
      const waiting = get(input.childThreadInputsAtom(parent))
        .filter(({ hasPendingUserInput, hasPendingApprovals }) =>
          Boolean(hasPendingUserInput || hasPendingApprovals),
        )
        .flatMap(({ environmentId, id }) => waitingOf(get, { environmentId, threadId: id }));
      const keyOf = ({ environmentId, ask }: PlacedAsk) =>
        JSON.stringify([environmentId, ask.threadId, ask.id]);
      const waits = new Set(waiting.map(keyOf));
      for (const one of waiting) shown.set(keyOf(one), one);
      const over: Array<PlacedAsk> = [];
      for (const [id, one] of shown) {
        if (waits.has(id)) continue;
        const { environmentId, ask } = one;
        const { threadId } = ask;
        const projection = Option.getOrNull(
          get(input.threadStateAtom({ environmentId, threadId })).data,
        );
        const as =
          projection === null
            ? null
            : (secretsOf(projection).find(({ item }) => item.id === ask.id)?.as ?? null);
        const ended = ask.ended ?? (as === null ? null : { as, at: now() });
        // Out of reach or shared by now, it only does not show here any more.
        if (ended === null || now() - ended.at >= ENDED_SHOWN_MS) {
          shown.delete(id);
          continue;
        }
        const last = { environmentId, ask: { ...ask, ended } };
        shown.set(id, last);
        over.push(last);
      }
      if (over.length > 0) {
        const first = Math.min(...over.map(({ ask }) => ask.ended!.at));
        // oxlint-disable-next-line effecttsgo/global-timers -- an atom reads itself again, outside any fiber
        const timer = setTimeout(() => get.refreshSelf(), first + ENDED_SHOWN_MS - now());
        get.addFinalizer(() => clearTimeout(timer));
      }
      return [...waiting, ...over].sort((left, right) => left.ask.since - right.ask.since);
    }).pipe(
      Atom.withEquality(arrayElementsEqual<PlacedAsk>),
      Atom.withLabel(`fwai-remote-asks:${key}`),
    );
  });
  return (ref) => family(threadKey(ref));
}
