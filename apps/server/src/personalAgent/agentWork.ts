// fwai: a colleague's approved work from its start to its report: the agent's window adds context
// before it starts, the work thread asks its owner for more, and grants end with the request. The
// store holds what is open, so every step can be taken again after a restart.
import {
  CommandId,
  type AgentRequest,
  type FwaiConfirmCardId,
  MessageId,
  isAgentRequestOpen,
  type OrchestrationV2Notification,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  PersonalAgentError,
  type RuntimeMode,
  type ThreadId,
  type VaultEntryId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";

import type * as FwaiConfirmCards from "../fwai/confirmCards/FwaiConfirmCards.ts";
import { isActiveRun } from "../orchestration-v2/CommandPolicy.ts";
import { contextBoundaryOrdinal } from "../orchestration-v2/contextBoundary.ts";
import type * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { cancelledBeforeStart } from "../orchestration-v2/RestartBackgroundNote.ts";
import { parseAgentWorkKey } from "./agentWorkKey.ts";
import {
  workAnswersText,
  workAskNotice,
  workAskQuestion,
  workStartNotice,
  workStartReminder,
  workTaskText,
} from "./agentWorkText.ts";
import type {
  AgentWorkAsk,
  AgentWorkRecord,
  PersonalAgentConfig,
  PersonalAgentStore,
} from "./PersonalAgentStore.ts";
import { workThreadId } from "./personalAgentPolicy.ts";

/** What is known of a request now; unknown while the relay has not been read since the start. */
export type KnownRequest =
  | { readonly known: false }
  | { readonly known: true; readonly request: AgentRequest | null };

export interface AgentWorkDeps {
  readonly store: Pick<PersonalAgentStore["Service"], "get">;
  readonly persist: (
    change: (config: PersonalAgentConfig) => PersonalAgentConfig,
  ) => Effect.Effect<unknown, PersonalAgentError>;
  readonly orchestrator: Pick<
    Orchestrator.OrchestratorV2["Service"],
    "getThreadRecords" | "restartContinuationPending"
  >;
  readonly dispatch: (
    command: OrchestrationV2ServerCommand,
  ) => Effect.Effect<void, Orchestrator.OrchestratorV2Error>;
  readonly cards: Option.Option<FwaiConfirmCards.FwaiConfirmCards["Service"]>;
  /** The request a work key names, only while it is open here at exactly that key. */
  readonly requestAt: (key: string) => Effect.Effect<KnownRequest>;
  /** Reads the relay once; never call it while the service handles something. */
  readonly refresh: Effect.Effect<void>;
  /** One at a time with everything else the service handles. */
  readonly handling: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly liveWindow: Effect.Effect<ThreadId | null>;
  readonly isLive: (threadId: ThreadId) => Effect.Effect<boolean>;
  readonly notice: (input: {
    readonly key: string;
    readonly threadId: ThreadId;
    readonly text: string;
    readonly notification: OrchestrationV2Notification;
  }) => Effect.Effect<void, Orchestrator.OrchestratorV2Error>;
  readonly assign: (input: {
    readonly request: AgentRequest;
    readonly key: string;
    /** Another run of the same work: the ask it answers. */
    readonly again?: string;
    readonly task: string;
  }) => Effect.Effect<void, Orchestrator.OrchestratorV2Error>;
  readonly report: (
    request: AgentRequest,
    state: "running" | "failed",
    detail: string,
  ) => Effect.Effect<AgentRequest | null>;
  readonly draftReply: (request: AgentRequest, key: string) => Effect.Effect<void>;
  readonly projectTitle: (projectId: string) => Effect.Effect<string>;
  readonly accountLabel: (accountId: string) => string;
  readonly uuid: Effect.Effect<string>;
  /** Full access, or an administrator's lower limit. */
  readonly broadestMode: RuntimeMode;
  readonly isWorkRun: (run: OrchestrationV2Run, key: string) => boolean;
}

export type AgentWorkAskOutcome = "asked" | "closed" | "unknown";

const noticeKey = (stage: "notified" | "reminded", key: string) =>
  `work-${stage === "notified" ? "start" : "remind"}:${key}`;
const noticeMessageId = (stage: "notified" | "reminded", key: string) =>
  `personal-agent:${noticeKey(stage, key)}`;

const system = (summary: string): OrchestrationV2Notification => ({
  source: { kind: "system" },
  outcome: "updated",
  summary,
});

const sameNeed = (left: AgentWorkAsk["need"], right: AgentWorkAsk["need"]) =>
  left.kind === right.kind &&
  (left.kind !== "vault-use" || right.kind !== "vault-use" || left.entryId === right.entryId);

const projectOf = (request: AgentRequest) =>
  request.decision?.action.kind === "start_thread" ? request.decision.action.projectId : "";

const isTerminal = (run: OrchestrationV2Run) => run.status !== "queued" && !isActiveRun(run);

export const makeAgentWork = (deps: AgentWorkDeps) => {
  /** The cards open now, by ask: they are gone with the server, the asks are not. */
  const raised = new Map<string, FwaiConfirmCardId>();

  const recordOf = (key: string) =>
    Effect.map(deps.store.get, ({ work }) => work.find((record) => record.key === key));

  const update = (key: string, change: (record: AgentWorkRecord) => AgentWorkRecord) =>
    deps.persist((config) => {
      const current = config.work.find((record) => record.key === key) ?? {
        key,
        asks: [],
        grants: [],
      };
      return {
        ...config,
        work: [...config.work.filter((record) => record.key !== key), change(current)],
      };
    });

  /** Cleared before its cards go, so their withdrawal finds nothing to end. */
  const withdrawCards = (asks: ReadonlyArray<AgentWorkAsk>) =>
    Effect.forEach(
      asks,
      (ask) => {
        const cardId = raised.get(ask.id);
        raised.delete(ask.id);
        return cardId === undefined || deps.cards._tag === "None"
          ? Effect.void
          : deps.cards.value.withdraw(cardId);
      },
      { discard: true },
    );

  /** The request closed, was cancelled or started over: its asks and grants end with it. */
  const end = Effect.fn("AgentWork.end")(function* (record: AgentWorkRecord) {
    yield* deps.persist((config) => ({
      ...config,
      work: config.work.filter((entry) => entry.key !== record.key),
    }));
    yield* withdrawCards(record.asks);
  });

  const workRuns = (key: string) =>
    deps.orchestrator.getThreadRecords(workThreadId(key), ["runs", "turnItems"], {
      turnItemTypes: ["user_message"],
    });

  /** Every open ask ends with nothing applied, and the work is reported as failed. */
  const fail = Effect.fn("AgentWork.fail")(function* (
    record: AgentWorkRecord,
    request: AgentRequest,
    reason: string,
  ) {
    if (request.execution?.state === "running") {
      const updated = yield* deps.report(request, "failed", reason);
      // Not saved: the asks stay, and the next pass reports again.
      if (updated === null) return;
      yield* deps.draftReply(updated, record.key);
    }
    yield* update(record.key, (current) => ({ ...current, asks: [], start: undefined }));
    yield* withdrawCards(record.asks);
  });

  const start = Effect.fn("AgentWork.start")(function* (
    record: AgentWorkRecord,
    request: AgentRequest,
    context: string | undefined,
  ) {
    // Saved first: a reply drafted from private context must never go out by rules.
    yield* update(record.key, (current) => ({
      ...current,
      contextGiven: context !== undefined || current.contextGiven === true,
    }));
    yield* deps.assign({ request, key: record.key, task: workTaskText(request, context) });
    yield* update(record.key, (current) => ({ ...current, start: undefined }));
  });

  const startAlone = Effect.fn("AgentWork.startAlone")(
    function* (record: AgentWorkRecord, request: AgentRequest) {
      yield* start(record, request, undefined);
      yield* deps.report(request, "running", "Started without context from fwai Bot.");
    },
    (effect, record, request) =>
      Effect.catchCause(effect, (cause) =>
        Effect.logWarning("A colleague's approved work could not start", { cause }).pipe(
          Effect.andThen(fail(record, request, "The work could not start.")),
        ),
      ),
  );

  /** Whether the window is done with a notice; `missing` when it never got it. */
  const noticeState = Effect.fn("AgentWork.noticeState")(function* (
    windowId: ThreadId,
    messageId: string,
  ) {
    const { messages } = yield* deps.orchestrator.getThreadRecords(windowId, ["messages"], {
      messageIds: [MessageId.make(messageId)],
    });
    const message = messages.find((entry) => entry.id === messageId);
    if (message === undefined) return "missing" as const;
    const { runs } = yield* deps.orchestrator.getThreadRecords(windowId, ["runs"]);
    const busy = runs.some((run) => run.status === "queued" || isActiveRun(run));
    const run = runs.find((entry) => entry.id === message.runId);
    // The provider never read it into the reply it joined.
    if (run === undefined) return busy ? ("waiting" as const) : ("ended" as const);
    if (!isTerminal(run) || (yield* deps.orchestrator.restartContinuationPending(run))) {
      return "waiting" as const;
    }
    // A restart continues the run that read it in another one.
    let last = run;
    for (;;) {
      const next = runs.find((entry) => entry.restartContinuationOfRunId === last.id);
      if (next === undefined) return "ended" as const;
      if (!isTerminal(next)) return "waiting" as const;
      last = next;
    }
  });

  /** Takes a waiting start one step on; every state has a next one, so none waits for ever. */
  const advance = Effect.fn("AgentWork.advance")(function* (key: string) {
    const record = yield* recordOf(key);
    if (record?.start === undefined) return;
    const known = yield* deps.requestAt(key);
    if (!known.known) return;
    if (known.request?.status !== "accepted") return;
    const request = known.request;
    const threadId = workThreadId(key);
    if (!(yield* deps.isLive(threadId))) {
      return yield* fail(record, request, "The work thread was archived or deleted.");
    }
    const { runs } = yield* workRuns(key);
    // Assigned already; the server stopped before it wrote that down.
    if (runs.some((run) => deps.isWorkRun(run, key))) {
      yield* update(key, (current) => ({ ...current, start: undefined }));
      return;
    }
    const windowId = yield* deps.liveWindow;
    if (windowId === null) return yield* startAlone(record, request);
    const send = Effect.fnUntraced(function* (stage: "notified" | "reminded") {
      yield* deps.notice({
        key: noticeKey(stage, key),
        threadId: windowId,
        text:
          stage === "notified"
            ? workStartNotice({ request, project: yield* deps.projectTitle(projectOf(request)) })
            : workStartReminder(request.id),
        notification: system(
          stage === "notified"
            ? "Approved work waits for its context"
            : "Approved work still waits for its context",
        ),
      });
    });
    const { stage } = record.start;
    const state = yield* noticeState(windowId, record.start.noticeMessageId);
    if (state === "waiting") return;
    if (state === "ended" && stage === "reminded") return yield* startAlone(record, request);
    const next = state === "missing" ? stage : "reminded";
    if (next !== stage) {
      yield* update(key, (current) => ({
        ...current,
        start: { stage: next, noticeMessageId: noticeMessageId(next, key) },
      }));
    }
    yield* send(next).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("The agent's window could not be asked for context", { cause }).pipe(
          Effect.andThen(startAlone(record, request)),
        ),
      ),
    );
  });

  const cardInput = (key: string, ask: AgentWorkAsk): FwaiConfirmCards.StandingCardInput => {
    const { need, note } = ask;
    const reason = note === undefined ? {} : { reason: note };
    return {
      ...(need.kind === "vault-use"
        ? {
            tool: "request_secret",
            args: { name: need.name, ...reason },
            permissions: ["fwai.secrets.use" as const],
            need: { kind: "vault-use" as const, name: need.name },
            question: workAskQuestion(need),
          }
        : {
            tool: "t3_thread_configure",
            args: { runtimeMode: "full-access", ...reason },
            permissions: ["fwai.threads.escalate" as const],
            question: workAskQuestion(need),
          }),
      caller: { threadId: workThreadId(key), agentWorkRequest: true },
      onAnswer: (answer) => answered(key, ask.id, answer),
      onWithdraw: Effect.suspend(() => {
        raised.delete(ask.id);
        return deps.handling(settle(key));
      }).pipe(Effect.ignoreCause({ log: true })),
    };
  };

  /** Another account's run in the work thread's conversation or queue: nothing runs on after it. */
  const holdsOtherAccount = (records: {
    readonly thread: { readonly activeProviderThreadId: string | null };
    readonly runs: ReadonlyArray<OrchestrationV2Run>;
    readonly turnItems: Parameters<typeof contextBoundaryOrdinal>[0]["turnItems"];
  }) => {
    const boundary = contextBoundaryOrdinal(records);
    const { activeProviderThreadId } = records.thread;
    return records.runs.some(
      (run) =>
        (run.actingAccountId !== undefined || run.originBotDeliveryId !== undefined) &&
        !cancelledBeforeStart(run) &&
        (run.status === "queued" ||
          (run.startedAt !== null &&
            run.status !== "rolled_back" &&
            (run.ordinal >= boundary ||
              (run.providerThreadId !== null && run.providerThreadId === activeProviderThreadId)))),
    );
  };

  /**
   * Opens the cards of what is still asked; once all is answered, applies the answers together and
   * continues the work. Safe to run again at any point: every command's id comes from the asks.
   */
  const settle = Effect.fn("AgentWork.settle")(function* (key: string) {
    const record = yield* recordOf(key);
    if (record === undefined || record.asks.length === 0) return;
    const known = yield* deps.requestAt(key);
    if (!known.known) return;
    if (known.request?.status !== "accepted") return yield* end(record);
    const request = known.request;
    const threadId = workThreadId(key);
    if (!(yield* deps.isLive(threadId))) {
      return yield* fail(record, request, "The work thread was archived or deleted.");
    }
    const open = record.asks.filter((ask) => ask.answer === undefined);
    if (open.length > 0) {
      if (deps.cards._tag === "None") return;
      for (const ask of open) {
        if (raised.has(ask.id)) continue;
        raised.set(ask.id, yield* deps.cards.value.openStanding(cardInput(key, ask)));
      }
      return;
    }
    const records = yield* workRuns(key);
    if (holdsOtherAccount(records)) {
      return yield* fail(
        record,
        request,
        "Someone else wrote in the work thread, so it was not continued with what you allowed.",
      );
    }
    const approved = record.asks.filter((ask) => ask.answer === "approved");
    const last = record.asks.at(-1)!.id;
    if (
      approved.some(({ need }) => need.kind === "full-access") &&
      records.thread.runtimeMode !== deps.broadestMode
    ) {
      // A mode change ends a live provider session, so it waits for the asking turn to end.
      if (records.runs.some(isActiveRun)) return;
      // An id of its own: refused while background work holds the session, it is sent again later.
      yield* deps.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make(`personal-agent:work-mode:${yield* deps.uuid}`),
        threadId,
        runtimeMode: deps.broadestMode,
      });
    }
    const granted = approved.flatMap(({ need }) =>
      need.kind === "vault-use" ? [need.entryId] : [],
    );
    yield* update(key, (current) => ({
      ...current,
      grants: [...new Set([...current.grants, ...granted])],
    }));
    const continued = yield* deps
      .assign({ request, key, again: last, task: workAnswersText(record.asks) })
      .pipe(
        Effect.as(true),
        Effect.catchCause((cause) =>
          Effect.logWarning("A colleague's work could not be continued", { cause }).pipe(
            Effect.as(false),
          ),
        ),
      );
    if (!continued) return yield* fail(record, request, "The work could not be continued.");
    yield* update(key, (current) => ({ ...current, asks: [] }));
  });

  const logged = <E>(label: string, effect: Effect.Effect<void, E>) =>
    effect.pipe(Effect.catchCause((cause) => Effect.logWarning(label, { cause })));

  /** The request, asked of the relay once when it is not known. */
  const requestNow = Effect.fn("AgentWork.requestNow")(function* (key: string) {
    const known = yield* deps.requestAt(key);
    if (known.known) return known;
    yield* deps.refresh;
    return yield* deps.requestAt(key);
  });

  /** The owner's answer; false when it could not be saved. A late one applies nothing. */
  const answered = Effect.fn("AgentWork.answered")(
    function* (key: string, askId: string, answer: "approved" | "denied") {
      if (!(yield* requestNow(key)).known) return false;
      return yield* deps.handling(
        Effect.gen(function* () {
          const record = yield* recordOf(key);
          if (record?.asks.some((ask) => ask.id === askId) !== true) return true;
          yield* update(key, (current) => ({
            ...current,
            asks: current.asks.map((ask) => (ask.id === askId ? { ...ask, answer } : ask)),
          }));
          raised.delete(askId);
          yield* logged("A colleague's work could not be continued yet", settle(key));
          return true;
        }),
      );
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("The answer to a colleague's work was not saved", { cause }).pipe(
        Effect.as(false),
      ),
    ),
  );

  return {
    recordOf,

    /** Before the owner's rules accept a request: its text must never reach the window. */
    markByRules: (key: string) => update(key, (current) => ({ ...current, byRules: true })),

    /**
     * How approved work starts: it waits for the window's context, starts alone without a window,
     * or, accepted by the owner's rules, starts alone because nobody approved its text.
     */
    prepareStart: Effect.fn("AgentWork.prepareStart")(function* (key: string) {
      const record = yield* recordOf(key);
      if (record?.byRules === true) return "by_rules" as const;
      if (record?.start !== undefined || record?.contextGiven !== undefined) {
        return "waits" as const;
      }
      if ((yield* deps.liveWindow) === null) return "alone" as const;
      yield* update(key, (current) => ({
        ...current,
        start: { stage: "notified", noticeMessageId: noticeMessageId("notified", key) },
      }));
      return "waits" as const;
    }),

    advance: (key: string) =>
      logged("A colleague's approved work could not go on yet", advance(key)),

    /** A run ended in a work thread: answers that waited for it apply now. */
    workRunEnded: (key: string) =>
      deps.handling(logged("A colleague's work could not be continued yet", settle(key))),

    /** The work thread was archived or deleted: its work ends, whatever it waited for. */
    workThreadGone: Effect.fn("AgentWork.workThreadGone")(function* (key: string) {
      if (!(yield* requestNow(key)).known) return;
      yield* deps.handling(
        logged(
          "The work of a colleague's gone thread could not be ended",
          Effect.gen(function* () {
            const known = yield* deps.requestAt(key);
            if (!known.known || known.request?.status !== "accepted") return;
            if (yield* deps.isLive(workThreadId(key))) return;
            const record = (yield* recordOf(key)) ?? { key, asks: [], grants: [] };
            yield* fail(record, known.request, "The work thread was archived or deleted.");
          }),
        ),
      );
    }),

    /** Everything open, taken one step on; what belongs to a closed request ends. */
    sweep: Effect.gen(function* () {
      for (const record of (yield* deps.store.get).work) {
        const known = yield* deps.requestAt(record.key);
        if (!known.known) continue;
        if (known.request === null || !isAgentRequestOpen(known.request.status)) {
          yield* logged("A closed request's work could not be cleared", end(record));
          continue;
        }
        yield* logged("A colleague's approved work could not go on yet", advance(record.key));
        yield* logged("A colleague's work could not be continued yet", settle(record.key));
      }
    }),

    /** The window's answer to `workStartNotice`. */
    startWith: Effect.fn("AgentWork.startWith")(function* (requestId: string, context: string) {
      const find = Effect.map(deps.store.get, ({ work }) =>
        work.find((record) => parseAgentWorkKey(record.key).requestId === requestId),
      );
      const waiting = yield* find;
      if (waiting === undefined) {
        return yield* new PersonalAgentError({
          reason: "not_found",
          detail: "No approved work waits for context under that request id.",
        });
      }
      yield* requestNow(waiting.key);
      yield* deps.handling(
        Effect.gen(function* () {
          const record = yield* find;
          const known = record === undefined ? undefined : yield* deps.requestAt(record.key);
          if (record?.start === undefined || known?.known !== true) {
            return yield* new PersonalAgentError(
              record?.start === undefined
                ? { reason: "invalid", detail: "That work has already started." }
                : { reason: "relay_unavailable" },
            );
          }
          if (known.request?.status !== "accepted") {
            return yield* new PersonalAgentError({
              reason: "not_found",
              detail: "That request is no longer open.",
            });
          }
          const given = context.trim();
          yield* start(record, known.request, given === "" ? undefined : given).pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("A colleague's approved work could not start", { cause }),
            ),
            Effect.mapError(
              () =>
                new PersonalAgentError({ reason: "failed", detail: "The work could not start." }),
            ),
          );
        }),
      );
    }),

    /** Opens a card for something the work thread needs; the same open ask is not opened twice. */
    ask: Effect.fn("AgentWork.ask")(
      function* (key: string, need: AgentWorkAsk["need"], note: string | undefined) {
        if (!(yield* requestNow(key)).known) return "unknown" as const;
        return yield* deps.handling(
          Effect.gen(function* () {
            const known = yield* deps.requestAt(key);
            if (!known.known) return "unknown" as const;
            const request = known.request;
            // Finished work has its answer drafted: nothing may run on behind it.
            if (request?.status !== "accepted" || request.execution?.state !== "running") {
              return "closed" as const;
            }
            const record = yield* recordOf(key);
            if (record?.asks.some((ask) => sameNeed(ask.need, need)) === true) {
              return "asked" as const;
            }
            const id = yield* deps.uuid;
            yield* update(key, (current) => ({
              ...current,
              asks: [...current.asks, { id, need, ...(note === undefined ? {} : { note }) }],
            }));
            yield* settle(key);
            const windowId = yield* deps.liveWindow;
            if (windowId !== null) {
              yield* deps
                .notice({
                  key: `work-ask:${id}`,
                  threadId: windowId,
                  text: workAskNotice({
                    request,
                    fromLabel: deps.accountLabel(request.from.accountId),
                    project: yield* deps.projectTitle(projectOf(request)),
                    need,
                  }),
                  notification: system("A colleague's work asks for more permission"),
                })
                .pipe(Effect.ignoreCause({ log: true }));
            }
            return "asked" as const;
          }),
        );
      },
      Effect.catchCause((cause) =>
        Effect.logWarning("A colleague's work could not ask its owner", { cause }).pipe(
          Effect.as("unknown" as const),
        ),
      ),
    ) as (
      key: string,
      need: AgentWorkAsk["need"],
      note: string | undefined,
    ) => Effect.Effect<AgentWorkAskOutcome>,

    /** Whether the owner allowed this entry for the request, which is still open at this key. */
    granted: Effect.fn("AgentWork.granted")(function* (key: string, entryId: VaultEntryId) {
      const record = yield* recordOf(key);
      if (record?.grants.includes(entryId) !== true) return false;
      const known = yield* requestNow(key);
      return known.known && known.request?.status === "accepted";
    }),
  };
};
