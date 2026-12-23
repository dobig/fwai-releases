// fwai: what fwai adds to upstream's orchestrator tools: `t3_thread_read`'s diff view, and
// `schedule_task`'s model, workspace, webhook deliveries and token rotation, and
// `t3_thread_list`'s threads others shared with the user.
import { isRuntimeModeAbove, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { Tool } from "effect/ai";

import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as McpToolAccess from "../McpToolAccess.ts";
import { readCaller, unavailable } from "../threadAccess.ts";
import { OrchestratorToolkit } from "../toolkits/orchestrator/tools.ts";
import { readDiff } from "./threadToolActions.ts";
import { listSharedWithMe } from "./sharing/sharedWithMe.ts";

type ScheduleParams = Tool.Parameters<(typeof OrchestratorToolkit)["tools"]["schedule_task"]>;

/** A task the caller may see: one whose runs stay within its own runtime mode. */
const loadTask = Effect.fn("fwai.mcp.loadScheduledTask")(function* (input: ScheduleParams) {
  const scheduledTaskId = input.scheduledTaskId;
  if (scheduledTaskId === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "This action needs `scheduledTaskId`.",
    });
  }
  const service = yield* Effect.serviceOption(ScheduledTaskService.ScheduledTaskService);
  if (Option.isNone(service)) return yield* unavailable();
  const { tasks } = yield* service.value.list().pipe(Effect.mapError(unavailable));
  const task = tasks.find((entry) => entry.id === scheduledTaskId);
  const { limits } = yield* readCaller();
  if (task === undefined || isRuntimeModeAbove(task.runtimeMode, limits.runtimeMode)) {
    return yield* new OrchestratorMcpFailure({
      code: "task_not_found",
      message: `Scheduled task ${scheduledTaskId} was not found.`,
    });
  }
  return { task, scheduler: service.value };
});

const failed = (error: { readonly message: string }) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });

const webhookDeliveries = Effect.fn("fwai.mcp.webhookDeliveries")(function* (
  input: ScheduleParams,
) {
  const { task, scheduler } = yield* loadTask(input);
  if (input.deliveryId !== undefined) {
    const { delivery } = yield* scheduler
      .getWebhookDelivery({ id: task.id, deliveryId: input.deliveryId, acceptAnyOutcome: true })
      .pipe(Effect.mapError(failed));
    return { scheduledTaskId: task.id, delivery };
  }
  const { deliveries } = yield* scheduler
    .listWebhookDeliveries({ id: task.id, acceptAnyOutcome: true })
    .pipe(Effect.mapError(failed));
  return { scheduledTaskId: task.id, deliveries };
});

const rotateWebhookToken = Effect.fn("fwai.mcp.rotateWebhookToken")(function* (
  input: ScheduleParams,
) {
  const { task, scheduler } = yield* loadTask(input);
  if (task.webhook === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "This scheduled task has no webhook.",
    });
  }
  const rotated = yield* scheduler
    .rotateWebhookToken({ id: task.id })
    .pipe(Effect.mapError(failed));
  const url = rotated.task.webhook?.url;
  return {
    scheduledTaskId: task.id,
    ...(url == null || rotated.task.blockedByPolicy !== undefined ? {} : { webhookUrl: url }),
  };
});

const isScheduleAction = (input: ScheduleParams) =>
  input.action === "webhook_deliveries" || input.action === "rotate_webhook_token";

const scheduleActions = McpToolAccess.either(
  (input: ScheduleParams) => input.action === "webhook_deliveries",
  McpToolAccess.reads(webhookDeliveries),
  McpToolAccess.writes(rotateWebhookToken),
);

type Handlers = McpToolAccess.Handlers<(typeof OrchestratorToolkit)["tools"]>;

/** Upstream's declaration as `either` takes it: upstream handlers ignore the handler context. */
const asOneArgument = <P, A, E, R>(
  declaration: McpToolAccess.Declaration<(params: P, context: never) => Effect.Effect<A, E, R>>,
) => declaration as unknown as McpToolAccess.Declaration<(params: P) => Effect.Effect<A, E, R>>;

/** The orchestrator toolkit's handlers: upstream's, with fwai's routed in. */
export const layer = (handlers: Handlers) =>
  McpToolAccess.toLayer(OrchestratorToolkit, {
    ...handlers,
    schedule_task: McpToolAccess.either(
      isScheduleAction,
      scheduleActions,
      asOneArgument(handlers.schedule_task),
    ),
    t3_thread_list: McpToolAccess.either(
      (input) => input.sharedWithMe === true,
      McpToolAccess.reads(listSharedWithMe),
      asOneArgument(handlers.t3_thread_list),
    ),
    t3_thread_read: McpToolAccess.either(
      (input) => input.view === "diff",
      McpToolAccess.readsHistory(readDiff),
      asOneArgument(handlers.t3_thread_read),
    ),
  });
