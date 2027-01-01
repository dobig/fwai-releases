// fwai: a permission request of a task the personal agent's window delegated wakes the window,
// which answers it or, where only its user may, tells them at once (docs/user/personal-agent.md).
import {
  CommandId,
  type EnvironmentId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2RuntimeRequest,
  type ThreadId,
} from "@t3tools/contracts";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import {
  parentRunIdentity,
  parentRunWakeFields,
} from "../orchestration-v2/fwai/delegatedWakeIdentity.ts";
import {
  TASK_APPROVAL_WAKE_PREFIX,
  taskApprovalWake,
  taskApprovalWakeId,
  workApprovalWake,
} from "../orchestration-v2/fwai/taskApprovalWake.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import { threadMarker } from "./agentWorkMarker.ts";
import { isApprovedTask } from "./agentTaskGrant.ts";
import { makeTaskWaits, type TaskWaits } from "./agentTaskWaits.ts";
import { windowVerdict } from "./agentWindowTask.ts";
import { askPlace } from "./jobs/askPlace.ts";
import { jobsLive } from "./jobs/jobsLive.ts";
import * as PersonalAgentService from "./PersonalAgentService.ts";
import * as PersonalAgentStore from "./PersonalAgentStore.ts";

/** A task's question wakes the window through `DelegatedTaskQuestionReactor`, an opened thread's here. */
const WAKING_KINDS: ReadonlySet<OrchestrationV2RuntimeRequest["kind"]> = new Set([
  "command",
  "file-read",
  "file-change",
  "permission",
  "mcp-elicitation",
  "user_input",
]);

interface ApprovalDeps {
  readonly orchestrator: Pick<Orchestrator.OrchestratorV2["Service"], "dispatch">;
  readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
  readonly store: Pick<PersonalAgentStore.PersonalAgentStore["Service"], "get">;
  readonly environmentId: Effect.Effect<EnvironmentId>;
  readonly waits: TaskWaits;
  /** Requests nobody was told of because the agent was off, by id; asked again once it is on. */
  readonly missed: Map<string, RequestEvent>;
  /** When the window last heard of a card its user has before them. */
  readonly told: { at: number | null };
}

const SAME_BATCH_MS = 2 * 60_000;

type RequestEvent = Extract<
  OrchestrationV2DomainEvent,
  { readonly type: "runtime-request.updated" }
>;

/** A settled request leaves nothing to decide: its wake, if still queued, is dropped. */
const cancelWake = Effect.fnUntraced(function* (
  deps: Pick<ApprovalDeps, "orchestrator" | "projections">,
  windowId: ThreadId,
  request: Pick<OrchestrationV2RuntimeRequest, "id">,
) {
  const { runs } = yield* deps.projections.getThreadRecords(windowId, ["runs"], {
    runStatuses: ["queued"],
  });
  const queued = runs.find(
    (run) => run.status === "queued" && run.userMessageId === taskApprovalWakeId(request),
  );
  if (queued === undefined) return;
  yield* deps.orchestrator.dispatch({
    type: "queued-run.cancel",
    // By the run, so a wake queued again later can be cancelled again.
    commandId: CommandId.make(`${TASK_APPROVAL_WAKE_PREFIX}cancel:${queued.id}`),
    threadId: windowId,
    runId: queued.id,
  });
});

/** What the window is woken with for a pending request, and whether it may answer it itself. */
const wakeFor = Effect.fn("AgentTaskApprovals.wakeFor")(function* (
  deps: Pick<ApprovalDeps, "projections" | "store" | "environmentId">,
  windowId: ThreadId,
  threadId: ThreadId,
  request: OrchestrationV2RuntimeRequest,
) {
  const { projections, store } = deps;
  const { thread } = yield* projections.getThreadRecords(threadId, []);
  const environmentId = yield* deps.environmentId;
  const marker = threadMarker(thread);
  if (marker !== undefined) {
    // Its question shows as one in its own thread; this notice speaks of a permission.
    if (request.kind === "user_input") return null;
    // A colleague's work is its owner's to decide, whatever the window could for its own tasks.
    const link = formatThreadLink({ environmentId, threadId });
    return {
      decides: false,
      carded: false,
      command: workApprovalWake({ windowId, marker, request, link }),
    };
  }
  const verdict = yield* windowVerdict(projections, threadId, windowId, request.id, {
    mayApproveTask: (id, mode) =>
      Effect.map(store.get, ({ approvedTasks }) => isApprovedTask(approvedTasks, id, mode)),
    openedThread: (id) =>
      Effect.map(store.get, ({ openedThreads }) =>
        openedThreads.find((record) => record.threadId === id),
      ),
  });
  if (verdict === null) return null;
  const { kind, supervised, task, opened, ownersOwn } = verdict;
  const question = request.kind === "user_input";
  // A task's question has upstream's own wake.
  if (question && !opened) return null;
  // The owner's client only where nobody else's run asked or delegated on the way.
  const identity = yield* (ownersOwn ? parentRunWakeFields : parentRunIdentity)(projections, task);
  if (Option.isNone(identity)) return null;
  // Where tasks' cards are passed up by the server, one that others can reach stays where it is.
  const place =
    kind === "notify" && !opened && jobsLive()
      ? yield* askPlace(
          {
            findThread: projections.findThread,
            records: (id) => projections.getThreadRecords(id, ["runs", "contextTransfers"]),
            isJobThread: () => Effect.succeed(false),
            currentWindow: windowId,
          },
          threadId,
        )
      : null;
  const carded = jobsLive() && !opened && place?.apart !== true;
  return {
    decides: kind === "decide" || (question && kind === "tell"),
    carded,
    command: {
      ...taskApprovalWake({
        windowId,
        task,
        threadId,
        request,
        kind,
        supervised,
        opened,
        question,
        ...(place?.apart === true ? { apart: true } : {}),
        ...(carded ? { carded } : {}),
        // A title someone else could have set stays out of the window.
        link: formatThreadLink(
          { environmentId, threadId },
          kind === "notify" ? undefined : thread.title,
        ),
      }),
      ...identity.value,
    },
  };
});

export const handleTaskApproval = Effect.fn("AgentTaskApprovals.handle")(function* (
  deps: ApprovalDeps,
  event: OrchestrationV2DomainEvent,
) {
  if (event.type !== "runtime-request.updated" || !WAKING_KINDS.has(event.payload.kind)) return;
  const { orchestrator, projections, store, waits } = deps;
  const { enabled, threadId: windowId } = yield* store.get;
  const pending = event.payload.status === "pending";
  // What settles while the agent is off still ends what was sent for it.
  if (windowId === null) return;
  deps.missed.delete(event.payload.id);
  if (!enabled && pending) {
    deps.missed.set(event.payload.id, event);
    return;
  }
  // The event may be behind: the request can have settled since.
  const request = pending
    ? yield* projections.getRuntimeRequest(event.threadId, event.payload.id)
    : undefined;
  if (request?.status !== "pending") {
    yield* cancelWake(deps, windowId, event.payload);
    yield* waits.settled(event.threadId, event.payload.id);
    return;
  }
  if (request.responseCapability.type === "not_resumable") return;
  const wake = yield* wakeFor(deps, windowId, event.threadId, request);
  if (wake === null) return;
  if (wake.decides) {
    yield* orchestrator.dispatch(wake.command);
    return;
  }
  yield* waits.asked(
    event.threadId,
    request.id,
    // Judged again when it is sent: the user may have answered, left the task to the window, or
    // turned the agent off.
    Effect.gen(function* () {
      if (!(yield* store.get).enabled) {
        deps.missed.set(request.id, event);
        return false;
      }
      const current = yield* projections.getRuntimeRequest(event.threadId, request.id);
      if (current?.status !== "pending") return false;
      const now = yield* wakeFor(deps, windowId, event.threadId, current);
      if (now === null) return false;
      const at = yield* Clock.currentTimeMillis;
      // Several tasks stop at once: their cards are there, and one turn speaks for all of them.
      // One the window may answer itself by now is no card for them.
      const isCard = now.carded && !now.decides;
      if (isCard && at - (deps.told.at ?? -Infinity) < SAME_BATCH_MS) return true;
      yield* orchestrator.dispatch(now.command);
      if (isCard) deps.told.at = at;
      return true;
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("telling the user that a task waits for them failed", {
          threadId: event.threadId,
          cause,
        }).pipe(Effect.as(false)),
      ),
    ),
  );
});

/** The agent is on again: what still waits of the requests made meanwhile, by the usual rules. */
export const handleTurnedOn = Effect.fn("AgentTaskApprovals.turnedOn")(function* (
  deps: ApprovalDeps,
) {
  const missed = [...deps.missed.values()];
  deps.missed.clear();
  yield* Effect.forEach(missed, (event) => handleLogged(deps, event), { discard: true });
});

const handleLogged = (deps: ApprovalDeps, event: OrchestrationV2DomainEvent) =>
  handleTaskApproval(deps, event).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("waking the agent window for a task's permission request failed", {
        threadId: event.threadId,
        cause,
      }),
    ),
  );

/** No catch-up at start: a live request ends with its provider session. */
export const layerWatcher = Layer.effectDiscard(
  Effect.gen(function* () {
    const deps = {
      orchestrator: yield* Orchestrator.OrchestratorV2,
      projections: yield* ProjectionStore.ProjectionStoreV2,
      store: yield* PersonalAgentStore.PersonalAgentStore,
      environmentId: (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId,
      waits: yield* makeTaskWaits,
      missed: new Map<string, RequestEvent>(),
      told: { at: null },
    };
    const { turnedOn } = yield* PersonalAgentService.PersonalAgentService;
    yield* forkParked(
      // One after the other, so a request handled as the agent turns on is not lost between them.
      Stream.merge(deps.orchestrator.streamDomainEvents, turnedOn).pipe(
        Stream.runForEach((event) =>
          event === "turned-on" ? handleTurnedOn(deps) : handleLogged(deps, event),
        ),

        Effect.catchCause((cause) =>
          Effect.logWarning("agent task approval event stream failed", { cause }),
        ),
      ),
    );
  }),
);
