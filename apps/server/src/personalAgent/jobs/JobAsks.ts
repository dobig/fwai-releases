// fwai: what the tasks below fwai Bot's window, at any depth, wait on the user for. It holds no
// request of its own: it says which ones wait now and where they show, and each is answered in the
// thread that asked. Nothing here wakes an agent, and no value a user fills in ever comes this way.
import {
  type FwaiConfirmCard,
  type FwaiJobAsk,
  type FwaiJobAskOutcome,
  FwaiJobAsks,
  type FwaiJobId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts";
import { agentName, isOthersRun } from "@t3tools/shared/fwaiThreadOwner";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as FwaiConfirmCards from "../../fwai/confirmCards/FwaiConfirmCards.ts";
import { isActiveRun } from "../../orchestration-v2/CommandPolicy.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../../serverActivation.ts";
import * as PersonalAgentService from "../PersonalAgentService.ts";
import { type AskPlace, askPlace } from "./askPlace.ts";
import { clip, type Job, jobLabel, questionsOf } from "./jobModel.ts";
import * as JobReader from "./JobReader.ts";
import { questionDueAt } from "./JobReader.ts";
import * as JobService from "./JobService.ts";
import type { AskedOfUser } from "./jobState.ts";
import * as JobStore from "./JobStore.ts";

/** An ended request stays this long where it was shown, to say how it ended. */
const ENDED_SHOWN_MS = 60_000;
/** What of a thread above changes neither who can reach it nor where it stands. */
const IRRELEVANT: ReadonlySet<OrchestrationV2DomainEvent["type"]> = new Set([
  "thread.visited",
  "thread.visit-recorded",
  "thread.marked-unread",
  "thread.pull-request-synced",
  "thread.pull-request-link-updated",
  "thread.issue-synced",
  "thread.pinned",
  "thread.unpinned",
  "thread.pin-reordered",
  "thread.active-reordered",
  "thread.tags-updated",
  "thread.snoozed",
  "thread.unsnoozed",
]);

/** The Bot can still read for this long that it was filled in. */
const ENDED_KEPT_MS = 60 * 60_000;

const NAME_MAX = 40;
/** A task sent without a name goes by its whole brief: the first sentence, without paths, tells. */
const askerName = (title: string) => {
  if ([...title].length <= NAME_MAX) return agentName(title);
  const [first = title] = title.split(/(?<=[。！？!?；;])|(?<=\.)\s|\n+/u);
  const words = first.replaceAll(
    /(?:~|\b[A-Za-z]:)?(?:[\\/][^\s\\/，。；;“”"']+){2,}[\\/]?/gu,
    "…",
  );
  return agentName(clip(words.replace(/[。；;]$/u, ""), NAME_MAX));
};

const sameAsks = Schema.toEquivalence(FwaiJobAsks);

type Failure =
  | ProjectionStore.ProjectionStoreV2Error
  | JobStore.JobStoreError
  | JobService.JobServiceFailure;

/** A thread with something open, shown to the user or still for an agent above to answer. */
interface Watched {
  /** Some of it is still an agent's to answer: that agent's turns and the clock can change it. */
  readonly held: boolean;
  readonly above: ReadonlyArray<ThreadId>;
  readonly asks: ReadonlyArray<FwaiJobAsk>;
  /** The job it works for, and whether the user put that aside: then nothing of it shows. */
  readonly job: number | null;
  readonly aside: boolean;
}

export class JobAsks extends Context.Service<
  JobAsks,
  {
    readonly subscribe: Stream.Stream<FwaiJobAsks>;
    /** Those that wait and those that ended lately, for the Bot. */
    readonly recent: Effect.Effect<ReadonlyArray<FwaiJobAsk>>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void, Failure>;
    readonly handleCards: (cards: ReadonlyArray<FwaiConfirmCard>) => Effect.Effect<void, Failure>;
    /** Everything that waits already, when the server starts. */
    /** Those jobs were changed: one put aside asks nothing until it is taken up again. */
    readonly jobsChanged: (jobIds: ReadonlyArray<number>) => Effect.Effect<void, Failure>;
    readonly start: Effect.Effect<void, Failure>;
    /** An agent that was asked first may have had its turn by now; what ended long ago goes. */
    readonly round: Effect.Effect<void, Failure>;
  }
>()("t3/personalAgent/jobs/JobAsks") {}

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const agents = yield* PersonalAgentService.PersonalAgentService;
  const reader = yield* JobReader.JobReader;
  const store = yield* JobStore.JobStore;
  const jobs = yield* JobService.JobService;
  const watched = new Map<ThreadId, Watched>();
  // Optional: only a whole server holds tool calls for its owner.
  const confirmCards = yield* Effect.serviceOption(FwaiConfirmCards.FwaiConfirmCards);
  /** Those that could not be read, for the next round. */
  const again = new Set<ThreadId>();
  let lastWindow: ThreadId | null = null;
  let ended: ReadonlyArray<FwaiJobAsk> = [];
  let cards: ReadonlyArray<FwaiConfirmCard> = [];
  const shown = yield* SubscriptionRef.make<FwaiJobAsks>({ asks: [] });
  const oneAtATime = yield* Semaphore.make(1);
  const lock = oneAtATime.withPermits(1);
  /** When a thread is looked at again, once an agent above has had its time to answer. */
  const dueAt = new Map<ThreadId, number>();
  const scope = yield* Effect.scope;

  const publish = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    ended = ended.filter((ask) => now - ask.ended!.at < ENDED_KEPT_MS);
    const waiting = [...watched.values()].flatMap(({ asks }) => asks);
    const asks = [
      ...waiting,
      ...ended.filter((ask) => now - ask.ended!.at < ENDED_SHOWN_MS),
    ].toSorted((left, right) => left.since - right.since || left.id.localeCompare(right.id));
    // Nor of one that an agent above is still to answer: its card comes when it is the user's.
    const aside = [...watched].flatMap(([id, one]) => (one.aside || one.held ? [id] : []));
    const next = { asks, ...(aside.length === 0 ? {} : { aside }) };
    if (!sameAsks(yield* SubscriptionRef.get(shown), next)) {
      yield* SubscriptionRef.set(shown, next);
    }
  });

  const detailOf = Effect.fnUntraced(function* (threadId: ThreadId) {
    const [latest] = yield* store.ofThread(threadId);
    if (latest === undefined) return null;
    const found = yield* store.detail(latest.jobId);
    const into = found?.job.body.filedInto;
    const detail = into == null ? found : yield* store.detail(into);
    return detail === null || detail.job.judgment === "filed" ? null : detail;
  });
  /** The nearest job: a task without one of its own works for the one above it. */
  const jobOf = Effect.fnUntraced(function* ({ asker, above }: AskPlace) {
    for (const threadId of [asker.id, ...above]) {
      const detail = yield* detailOf(threadId);
      if (detail !== null) return detail.job;
    }
    return null;
  });

  const secretsOf = Effect.fnUntraced(function* (threadId: ThreadId) {
    const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["secret_request"],
    });
    return turnItems.filter(
      (item): item is Extract<OrchestrationV2TurnItem, { type: "secret_request" }> =>
        item.type === "secret_request",
    );
  });

  /** Null while it still waits: then it only does not show here any more. */
  const outcomeOf = Effect.fnUntraced(function* (
    ask: FwaiJobAsk,
  ): Effect.fn.Return<FwaiJobAskOutcome | null, ProjectionStore.ProjectionStoreV2Error> {
    if ((yield* projections.getThreadShell(ask.threadId)) === null) return "closed";
    const { runs } = yield* projections.getThreadRecords(ask.threadId, ["runs"]);
    const waiting = runs.some(isActiveRun) ? null : "closed";
    switch (ask.what.kind) {
      case "secret": {
        const card = (yield* secretsOf(ask.threadId)).find(({ id }) => id === ask.id);
        const status = card?.secretStatus;
        if (status === "pending") return waiting;
        if (card?.expired === true) return "expired";
        return status === "saved" || status === "declined" ? status : "closed";
      }
      case "confirm": {
        if (cards.some(({ cardId }) => cardId === ask.id)) return waiting;
        const end = Option.isNone(confirmCards) ? null : yield* confirmCards.value.endOf(ask.id);
        return end === null || end === "withdrawn" ? "closed" : end === "denied" ? "declined" : end;
      }
      case "question":
      case "approval": {
        const request = yield* projections.getRuntimeRequest(
          ask.threadId,
          ask.id as RuntimeRequestId,
        );
        if (request?.status === "pending") return waiting;
        if (request?.status !== "resolved") return "closed";
        if (ask.what.kind === "question")
          return request.answers === undefined ? "closed" : "answered";
        if (request.decision === undefined) return "answered";
        return request.decision === "decline" || request.decision === "cancel"
          ? "declined"
          : "approved";
      }
    }
  });

  const asksOf = Effect.fnUntraced(function* (
    place: AskPlace,
    job: Job | null,
    waiting: ReadonlyArray<AskedOfUser>,
  ) {
    if (waiting.length === 0) return [];
    const { asker, task, above } = place;
    const secrets = waiting.some(({ kind }) => kind === "secret") ? yield* secretsOf(asker.id) : [];
    return waiting.flatMap(({ id, kind, since }): ReadonlyArray<FwaiJobAsk> => {
      const base = {
        id,
        threadId: asker.id,
        // A task of the window's goes by the name on record, which the user knows it by.
        ...(task.id === asker.id
          ? { title: agentName(job?.body.name ?? task.title) }
          : { title: askerName(asker.title), task: agentName(job?.body.name ?? task.title) }),
        above,
        ...(job === null ? {} : { job: jobLabel(job.id) as FwaiJobId }),
        since,
      };
      if (kind === "secret") {
        const item = secrets.find((entry) => entry.id === id);
        return item === undefined ? [] : [{ ...base, what: { kind, item } }];
      }
      if (kind === "confirm") {
        const card = cards.find((entry) => entry.cardId === id);
        return card === undefined ? [] : [{ ...base, what: { kind, card } }];
      }
      return [{ ...base, what: { kind } }];
    });
  });

  const look = Effect.fn("JobAsks.look")(function* (threadId: ThreadId) {
    const before = watched.get(threadId)?.asks ?? [];
    const currentWindow = yield* agents.currentWindow;
    const place = yield* askPlace(
      {
        findThread: projections.findThread,
        records: (id) => projections.getThreadRecords(id, ["runs", "contextTransfers"]),
        isJobThread: (id) => Effect.map(store.ofThread(id), (found) => found.length > 0),
        currentWindow,
      },
      threadId,
    );
    const now = yield* Clock.currentTimeMillis;
    const job = place === null ? null : yield* jobOf(place);
    const aside = place !== null && !place.apart && job?.judgment === "parked";
    const waiting =
      place === null || place.apart || aside
        ? []
        : yield* reader.askedIn(
            threadId,
            // Off, the Bot answers nothing: all of it is the user's.
            place.window === currentWindow ? currentWindow : null,
            now,
            yield* detailOf(threadId),
          );
    const asks = place === null ? [] : yield* asksOf(place, job, waiting);
    const gone = before.filter((ask) => !asks.some(({ id }) => id === ask.id));
    const over = (yield* Effect.forEach(gone, (ask) =>
      Effect.map(outcomeOf(ask), (as) => (as === null ? [] : [{ ...ask, ended: { as, at: now } }])),
    )).flat();
    const back = new Set(asks.map(({ id }) => id));
    ended = [...ended.filter(({ id }) => !back.has(id)), ...over];
    const pending = place === null ? [] : yield* pendingIn(threadId);
    if (place !== null && (asks.length > 0 || pending.length > 0)) {
      // One that is apart or aside waits for no turn: only a change of that brings it back.
      const held =
        !place.apart &&
        !aside &&
        pending.length > asks.filter(({ what }) => what.kind !== "confirm").length;
      watched.set(threadId, { above: place.above, asks, held, job: job?.id ?? null, aside });
      const due = held
        ? pending.flatMap((at) => (at === null ? [] : (questionDueAt(at, now) ?? [])))
        : [];
      if (due.length === 0) dueAt.delete(threadId);
      else dueAt.set(threadId, Math.min(...due));
    } else {
      watched.delete(threadId);
      dueAt.delete(threadId);
    }
    if (gone.length > 0 || asks.some(({ id }) => !before.some((ask) => ask.id === id))) {
      yield* jobs.threadChanged(threadId);
    }
  });

  /**
   * What an agent above it may still answer, or that shows nowhere for now: when each question was
   * asked, null for anything else.
   */
  const pendingIn = (threadId: ThreadId) =>
    projections
      .getThreadRecords(threadId, ["runs", "runtimeRequests", "turnItems"], {
        runtimeRequestStatuses: ["pending"],
        turnItemTypes: ["secret_request"],
      })
      .pipe(
        Effect.map(({ runs, runtimeRequests, turnItems }): ReadonlyArray<number | null> =>
          runs.some(isActiveRun)
            ? [
                ...runtimeRequests.flatMap(({ kind, createdAt }) =>
                  kind === "dynamic_tool_call" || kind === "auth_refresh"
                    ? []
                    : [kind === "user_input" ? DateTime.toEpochMillis(createdAt) : null],
                ),
                ...turnItems.flatMap((item) =>
                  item.type === "secret_request" && item.secretStatus === "pending" ? [null] : [],
                ),
              ]
            : [],
        ),
      );

  const lookAt: (threadIds: Iterable<ThreadId>) => Effect.Effect<void> = Effect.fnUntraced(
    function* (threadIds: Iterable<ThreadId>) {
      const ids = [...new Set(threadIds)];
      if (ids.length === 0) return;
      yield* Effect.forEach(
        ids,
        (threadId) =>
          look(threadId).pipe(
            Effect.andThen(Effect.sync(() => again.delete(threadId))),
            Effect.catchCause((cause) => {
              again.add(threadId);
              return Effect.logWarning("what a task waits for could not be read", {
                threadId,
                cause,
              });
            }),
          ),
        { discard: true },
      );
      yield* publish;
      // Only now: what was found is out before anything waits for the next look.
      const now = yield* Clock.currentTimeMillis;
      for (const threadId of ids) {
        const at = dueAt.get(threadId);
        if (at === undefined) continue;
        yield* Effect.suspend(() =>
          dueAt.get(threadId) === at
            ? Effect.andThen(
                Effect.sync(() => dueAt.delete(threadId)),
                lookAt([threadId]),
              )
            : Effect.void,
        ).pipe(lock, Effect.delay(at - now), Effect.forkIn(scope));
      }
    },
  );

  return JobAsks.of({
    subscribe: SubscriptionRef.changes(shown),
    recent: Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      return [
        ...[...watched.values()].flatMap(({ asks }) => asks),
        ...ended.filter((ask) => now - ask.ended!.at < ENDED_KEPT_MS),
      ];
    }),
    handle: Effect.fnUntraced(function* (event) {
      const { threadId } = event;
      if (
        event.type === "runtime-request.updated" ||
        (event.type === "turn-item.updated" && event.payload.type === "secret_request")
      ) {
        // One that an agent above tried to ask as well is the user's from then on.
        return yield* lookAt([
          threadId,
          ...[...watched].flatMap(([id, { above, held }]) =>
            held && above.includes(threadId) ? [id] : [],
          ),
        ]);
      }
      if (IRRELEVANT.has(event.type)) return;
      const run =
        event.type === "run.created" || event.type === "run.updated" ? event.payload : null;
      // One of those above it was shared, renamed, deleted, or took in somebody else's words.
      const moved =
        event.type.startsWith("thread.") ||
        event.type.startsWith("context-transfer.") ||
        (run !== null && isOthersRun(run));
      if (!moved && run === null) return;
      // Its turn ended, for a request that is still its to answer.
      const over = run !== null && run.status !== "queued" && !isActiveRun(run);
      yield* lookAt(
        [...watched].flatMap(([id, { above, held }]) =>
          id === threadId || (above.includes(threadId) && (moved || (over && held))) ? [id] : [],
        ),
      );
    }, lock),
    handleCards: Effect.fnUntraced(function* (next) {
      const changed = [
        ...next.filter((card) => !cards.some(({ cardId }) => cardId === card.cardId)),
        ...cards.filter((card) => !next.some(({ cardId }) => cardId === card.cardId)),
      ];
      cards = next;
      yield* lookAt(changed.map((card) => card.threadId));
    }, lock),
    jobsChanged: Effect.fnUntraced(function* (jobIds) {
      const moved: Array<ThreadId> = [];
      for (const [threadId, { job, aside, held, asks }] of watched) {
        if (job === null || !jobIds.includes(job)) continue;
        const detail = yield* store.detail(job);
        // fwai Bot may have left one that waited for an agent above to the user.
        const leftToUser =
          held &&
          detail !== null &&
          questionsOf(detail).some(
            ({ status, body }) =>
              status === "open" &&
              body.threadId === threadId &&
              body.leftToUser === true &&
              !asks.some(({ id }) => id === body.requestId),
          );
        if ((detail?.job.judgment === "parked") !== aside || leftToUser) moved.push(threadId);
      }
      yield* lookAt(moved);
    }, lock),
    start: Effect.gen(function* () {
      const { threads } = yield* projections.getShellSnapshot({ unsettledOnly: true });
      yield* lookAt(
        threads.flatMap((shell) => (shell.pendingRuntimeRequest === null ? [] : [shell.id])),
      );
    }).pipe(lock),
    round: Effect.gen(function* () {
      const currentWindow = yield* agents.currentWindow;
      // Turned on or off, the Bot answers for its tasks from here on, or no longer does.
      const switched = currentWindow !== lastWindow;
      lastWindow = currentWindow;
      yield* lookAt([
        ...again,
        ...[...watched].flatMap(([id, { held }]) => (held || switched ? [id] : [])),
      ]);
      if (ended.length > 0) yield* publish;
    }).pipe(lock),
  });
});

export const layer = Layer.effect(JobAsks, make);

const logged = <E, R>(effect: Effect.Effect<void, E, R>) =>
  Effect.catchCause(effect, (cause) =>
    Effect.logWarning("what fwai Bot's tasks wait for could not be kept up", { cause }),
  );

export const layerWatcher = Layer.effectDiscard(
  Effect.gen(function* () {
    const asks = yield* JobAsks;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const confirmCards = yield* Effect.serviceOption(FwaiConfirmCards.FwaiConfirmCards);
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        logged(asks.handle(event)),
      ).pipe(logged),
    );
    const store = yield* JobStore.JobStore;
    const changes = yield* store.changes;
    yield* forkParked(
      Stream.runForEach(changes, (jobIds) => logged(asks.jobsChanged(jobIds))).pipe(logged),
    );
    if (Option.isSome(confirmCards)) {
      yield* forkParked(
        Stream.runForEach(confirmCards.value.changes, (snapshot) =>
          logged(asks.handleCards(snapshot.cards)),
        ),
      );
    }
    yield* forkParked(
      Effect.andThen(
        logged(asks.start),
        logged(asks.round).pipe(Effect.repeat(Schedule.spaced("20 seconds")), Effect.asVoid),
      ),
    );
  }),
);
