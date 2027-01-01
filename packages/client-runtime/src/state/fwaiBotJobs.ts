// fwai: fwai Bot's jobs as one client holds them: whether an environment has them for this user, the
// list, and the window's cards kept open until they are answered. Each app makes one of these.
import type {
  EnvironmentId,
  FwaiJobId,
  FwaiJobsOlderInput,
  FwaiJobSummary,
  ScopedThreadRef,
  ServerConfig,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import { type FwaiJobsList, type KnownJobs, withOlderJobs } from "../fwai/botJobs/jobList.ts";
import { keepJobQuestions, windowQuestionsByReply } from "../fwai/botJobs/jobQuestions.ts";
import type { InlineOptionsTimelineMessage } from "../fwai/inlineOptions/inlineOptions.ts";
import { isPersonalAgentWindowThreadId } from "../fwai/personalAgentThreads.ts";
import { createFwaiJobAtoms } from "./fwaiJobs.ts";
import { awaitAtomResult } from "./runtime.ts";

type Cursor = NonNullable<FwaiJobsOlderInput["before"]>;
type EndedState = FwaiJobsOlderInput["state"] | null;
/** Which ended jobs a view needs beyond those the list came with. */
export interface OlderJobsNeed {
  readonly environmentId: EnvironmentId;
  /** Only those that ended this way, for a filter. */
  readonly state: EndedState;
  /** Everything since then, epoch ms, so that a group by date is whole. */
  readonly since: number | null;
  /** And this many pages more. */
  readonly pages: number;
}

const olderPage = (environmentId: EnvironmentId, before: Cursor, state: EndedState) => ({
  environmentId,
  input: { before, ...(state === null ? {} : { state }) },
});

export function createBotJobsState<R, E>(input: {
  readonly runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>;
  /** Whether this build has the feature (`botJobs`). */
  readonly open: boolean;
  readonly serverConfigAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
  readonly isSharedEnvironmentAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
}) {
  const atoms = createFwaiJobAtoms(input.runtime);

  /** The server keeps jobs, this build shows them, and they are the user's own. */
  const availableAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) =>
        input.open &&
        get(input.serverConfigAtom(environmentId))?.environment.capabilities.botJobs === true &&
        !get(input.isSharedEnvironmentAtom(environmentId)),
    ).pipe(Atom.withLabel(`fwai-bot-jobs:available:${environmentId}`)),
  );

  /** What was last known; null until the first list came, or where there are no jobs. */
  const listAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): FwaiJobsList | null =>
      get(availableAtom(environmentId))
        ? Option.getOrNull(AsyncResult.value(get(atoms.list({ environmentId, input: {} }))))
        : null,
    ).pipe(Atom.withLabel(`fwai-bot-jobs:list:${environmentId}`)),
  );

  const knownFamily = Atom.family((key: string) => {
    const { environmentId, state, since, pages } = JSON.parse(key) as OlderJobsNeed;
    return Atom.make((get): KnownJobs | null => {
      const list = get(listAtom(environmentId));
      if (list === null) return null;
      return withOlderJobs(list, { since, pages }, (before) => {
        const result = get(atoms.older(olderPage(environmentId, before, state)));
        const page = Option.getOrNull(AsyncResult.value(result));
        return page ?? (result._tag === "Failure" ? "failed" : "reading");
      });
    }).pipe(Atom.withLabel(`fwai-bot-jobs:known:${key}`));
  });

  const windowQuestionsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const list = get(listAtom(environmentId));
      return windowQuestionsByReply(list?.jobs.values() ?? [], list?.settledQuestions);
    }),
  );

  return {
    ...atoms,
    availableAtom,
    listAtom,
    /** The list with the older jobs a view needs. Null until the list came. */
    knownAtom: ({ environmentId, state, since, pages }: OlderJobsNeed) =>
      knownFamily(JSON.stringify({ environmentId, state, since, pages })),
    /** Reads the page again that failed. */
    retryOlder: (
      registry: AtomRegistry.AtomRegistry,
      environmentId: EnvironmentId,
      failed: Cursor,
      state: EndedState,
    ) => registry.refresh(atoms.older(olderPage(environmentId, failed, state))),
    /** The job as its computer has it now; null when that could not be read soon. */
    readNow: (
      registry: AtomRegistry.AtomRegistry,
      environmentId: EnvironmentId,
      job: FwaiJobId,
    ): Promise<FwaiJobSummary | null> =>
      awaitAtomResult(registry, atoms.record({ environmentId, input: { job } }), {
        refresh: true,
      }).pipe(
        Effect.timeout("2 seconds"),
        Effect.map((record) => record.job),
        Effect.catchCause(() => Effect.succeed(null)),
        Effect.runPromise,
      ),
    /** The Bot's window of an environment that keeps jobs: where everything about them shows. */
    isWindow: (get: Atom.AtomContext, ref: ScopedThreadRef) =>
      isPersonalAgentWindowThreadId(ref.threadId) && get(availableAtom(ref.environmentId)),
    /** Read a thread's messages through this, so the window's questions stay until answered. */
    keepQuestions: (
      get: Atom.AtomContext,
      ref: ScopedThreadRef,
      timeline: ReadonlyArray<InlineOptionsTimelineMessage>,
    ) =>
      isPersonalAgentWindowThreadId(ref.threadId) && get(availableAtom(ref.environmentId))
        ? keepJobQuestions(timeline, get(windowQuestionsAtom(ref.environmentId)))
        : timeline,
  };
}
