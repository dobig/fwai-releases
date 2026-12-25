import {
  type ChatBotPolicy,
  DEFAULT_CHAT_BOT_POLICY,
  type FwaiChatBotBindError,
  type FwaiClientGroupAiOperation,
  type FwaiGroupAiGroupView,
  type FwaiGroupAiList,
  type FwaiGroupAiPolicyChange,
  type FwaiGroupAiRequest,
  type FwaiGroupAiToolInput,
  type FwaiGroupSchedulesToolInput,
  RuntimeRequestId,
  ScheduledTaskId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ChatBotBindings from "../../../chatBot/ChatBotBindings.ts";
import * as ChatBotSchedules from "../../../chatBot/ChatBotSchedules.ts";
import * as ChatBotService from "../../../chatBot/ChatBotService.ts";
import * as ChatBotStore from "../../../chatBot/ChatBotStore.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import { readThread } from "../../threadAccess.ts";
import { requestOriginClient } from "../currentClient/originClient.ts";
import { failed, invalid } from "../secretInput.ts";
import { APPROVAL_KINDS, pendingWrite } from "../threadToolActions.ts";
import { FWAI_GROUP_AI_TOOL, FWAI_GROUP_SCHEDULES_TOOL, GroupAiToolkit } from "./tools.ts";

const need = <A>(value: A | undefined, name: string, action: string) =>
  value === undefined
    ? Effect.fail(invalid(`\`${action}\` needs \`${name}\`.`))
    : Effect.succeed(value);

/** Refusals the caller can act on are invalid requests; the rest failed on the way. */
export const bindFailure = (error: FwaiChatBotBindError) =>
  error.reason === "relay_unavailable" || error.reason === "failed"
    ? failed(`The group AI was not changed (${error.reason}).`)
    : invalid(`The group AI was not changed (${error.reason}).`);

/**
 * The chat bot services the tools read where they run. They are not tool dependencies, so
 * harnesses that build every tool need no stand-in the group chat gate would then read.
 */
const optional = <I, S, A>(
  tag: Parameters<typeof Effect.serviceOption<I, S>>[0],
  absent: A,
  read: (service: S) => Effect.Effect<A>,
) =>
  Effect.serviceOption(tag).pipe(
    Effect.flatMap(Option.match({ onNone: () => Effect.succeed(absent), onSome: read })),
  );

const heldRequests = optional(
  ChatBotStore.ChatBotStore,
  [] as ReadonlyArray<ChatBotStore.StoredDelivery>,
  (store) => store.open,
);

const heldRequest = (deliveryId: string) =>
  optional(
    ChatBotStore.ChatBotStore,
    undefined as ChatBotStore.StoredDelivery | undefined,
    (store) => store.get(deliveryId),
  );

const requestOf = (row: ChatBotStore.StoredDelivery): FwaiGroupAiRequest => ({
  deliveryId: row.deliveryId,
  chainId: row.envelope.chain.id,
  hop: row.envelope.chain.hop,
  state: row.state as FwaiGroupAiRequest["state"],
  trigger: row.envelope.trigger,
  rootUser: { userId: row.envelope.rootUser.userId, username: row.envelope.rootUser.username },
  updatedAt: row.updatedAt,
});

/** Asks the app the user sent this message from; answers with the groups it touched. */
const throughClient = Effect.fn("FwaiGroupAiTool.throughClient")(function* (
  operation: FwaiClientGroupAiOperation,
) {
  const result = yield* requestOriginClient({ action: "group_ai", operation });
  if (result.action !== "group_ai") return yield* failed("The app answered another action.");
  return result.groups;
});

/** The client reads at most this many groups per request. */
const READ_CHUNK = 50;

/** Groups as the relay has them for the app's account, a chunk per request; none still asks. */
const readGroups = Effect.fn("FwaiGroupAiTool.readGroups")(function* (
  conversationIds: ReadonlyArray<string>,
) {
  const chunks: Array<ReadonlyArray<string>> = [];
  for (let at = 0; at < conversationIds.length; at += READ_CHUNK) {
    chunks.push(conversationIds.slice(at, at + READ_CHUNK));
  }
  if (chunks.length === 0) chunks.push([]);
  const groups: Array<FwaiGroupAiGroupView> = [];
  for (const chunk of chunks) {
    groups.push(...(yield* throughClient({ op: "read", conversationIds: chunk })));
  }
  return groups;
});

const firstGroup = (groups: ReadonlyArray<FwaiGroupAiGroupView>) =>
  groups[0] === undefined
    ? Effect.fail(failed("The app sent no group back."))
    : Effect.succeed(groups[0]);

const botsState = Effect.flatMap(ChatBotBindings.ChatBotBindings, (bindings) => bindings.state);

/** The groups the owner's AIs here are in. */
const ownGroups = Effect.map(botsState, (state) => [
  ...new Set(state.bots.map((bot) => bot.conversationId)),
]);

const list = Effect.gen(function* () {
  const state = yield* botsState;
  const open = yield* heldRequests;
  const answer: FwaiGroupAiList = {
    relayLinked: state.relayLinked,
    tunnel: state.tunnel,
    bots: state.bots.map((bot) => ({
      ...bot,
      requests: open.filter((row) => row.botId === bot.id).map(requestOf),
    })),
  };
  return answer;
});

/** The server's list, and the relay's view of its groups when the run's app can read it. */
const listWithRelay = Effect.gen(function* () {
  const answer = yield* list;
  const conversationIds = [...new Set(answer.bots.map((bot) => bot.conversationId))];
  if (conversationIds.length === 0) return answer;
  const relay = yield* readGroups(conversationIds).pipe(
    Effect.map((groups) => ({ relay: groups })),
    Effect.catchTags({
      FwaiClientActionError: (error) => Effect.succeed({ relayNote: error.message }),
      OrchestratorMcpFailure: (error) => Effect.succeed({ relayNote: error.message }),
    }),
  );
  return { ...answer, ...relay };
});

/** One of this environment's AIs, as the last sync with the relay returned it. */
const ownBot = Effect.fn("FwaiGroupAiTool.ownBot")(function* (botId: string) {
  const bot = (yield* botsState).bots.find((candidate) => candidate.id === botId);
  if (bot === undefined) {
    return yield* invalid(`No group AI ${botId} on this environment; see \`list\`.`);
  }
  return bot;
});

const mergedPolicy = (base: ChatBotPolicy, change: FwaiGroupAiPolicyChange): ChatBotPolicy => {
  const next = { ...base };
  for (const [key, value] of Object.entries(change)) {
    if (value !== undefined) Object.assign(next, { [key]: value });
  }
  return next;
};

/** Only the fields given; the app merges `policy` onto the AI as the relay has it now. */
const updateChange = (input: FwaiGroupAiToolInput) => {
  const policy =
    input.policy === undefined
      ? undefined
      : Object.fromEntries(Object.entries(input.policy).filter(([, value]) => value !== undefined));
  return {
    ...(input.name === undefined ? {} : { name: input.name }),
    ...(input.instructions === undefined ? {} : { instructions: input.instructions }),
    ...(input.instructionsPublic === undefined
      ? {}
      : { instructionsPublic: input.instructionsPublic }),
    ...(policy === undefined || Object.keys(policy).length === 0
      ? {}
      : { policy: policy as FwaiGroupAiPolicyChange }),
  };
};

/** The group a request is in: as given, else as the request this environment holds says. */
const deliveryGroup = Effect.fn("FwaiGroupAiTool.deliveryGroup")(function* (
  input: FwaiGroupAiToolInput,
  deliveryId: string,
) {
  if (input.conversationId !== undefined) return input.conversationId;
  const row = yield* heldRequest(deliveryId);
  if (row === undefined) {
    return yield* invalid(
      "This environment does not hold that request; give `conversationId` (from `list`'s `relay`).",
    );
  }
  return row.envelope.conversation.id;
});

const chainGroup = Effect.fn("FwaiGroupAiTool.chainGroup")(function* (
  input: FwaiGroupAiToolInput,
  chainId: string,
) {
  if (input.conversationId !== undefined) return input.conversationId;
  const row = (yield* heldRequests).find((candidate) => candidate.envelope.chain.id === chainId);
  if (row === undefined) {
    return yield* invalid(
      "This environment holds no open request of that chain; give `conversationId`.",
    );
  }
  return row.envelope.conversation.id;
});

/** The approvals the delivery's own runs wait on, child threads included, in their threads. */
const waitingApprovals = Effect.fn("FwaiGroupAiTool.waitingApprovals")(function* (
  deliveryId: string,
) {
  const waiting = yield* optional(
    ChatBotService.ChatBotService,
    [] as ReadonlyArray<{ readonly requestId: string; readonly threadId: ThreadId }>,
    (service) => service.waitingRequests(deliveryId),
  );
  const found = [];
  for (const threadId of new Set(waiting.map((entry) => entry.threadId))) {
    const ids = new Set(
      waiting.filter((entry) => entry.threadId === threadId).map((entry) => entry.requestId),
    );
    const { projection } = yield* readThread(threadId, ["runtimeRequests"]);
    for (const request of projection.runtimeRequests) {
      if (!ids.has(request.id) || request.status !== "pending") continue;
      if (!APPROVAL_KINDS.has(request.kind)) continue;
      found.push({ threadId, request });
    }
  }
  return found;
});

/**
 * The owner answers an approval a group request waits on, in the thread it waits in.
 * `approve_for_run` also approves the request's other approvals of the same kind, those waiting
 * now and those it asks for until it ends, as the confirm card's answer does.
 */
const answerApproval = Effect.fn("FwaiGroupAiTool.answerApproval")(function* (
  input: FwaiGroupAiToolInput,
  action: "approve" | "approve_for_run" | "deny",
) {
  const deliveryId = yield* need(input.deliveryId, "deliveryId", action);
  const row = yield* heldRequest(deliveryId);
  if (row?.state !== "waiting") {
    return yield* invalid("That request is not waiting for your approval; see `list`.");
  }
  const approvals = yield* waitingApprovals(deliveryId);
  const chosen =
    input.requestId === undefined
      ? approvals.length === 1
        ? approvals[0]
        : undefined
      : approvals.find((approval) => approval.request.id === input.requestId);
  if (chosen === undefined) {
    return yield* invalid(
      approvals.length === 0
        ? "Nothing waits for your approval in that request."
        : `Give \`requestId\`: ${approvals.map((approval) => approval.request.id).join(", ")}.`,
    );
  }
  const capability = chosen.request.responseCapability;
  const takesFeedback = capability.type === "live" && capability.supportsFeedback === true;
  const feedback = action === "deny" ? input.feedback : undefined;
  yield* pendingWrite({
    action: action === "deny" ? "deny" : "approve",
    threadId: chosen.threadId,
    requestId: RuntimeRequestId.make(chosen.request.id),
    ...(feedback !== undefined && takesFeedback ? { feedback } : {}),
  });
  if (action === "approve_for_run") {
    yield* optional(ChatBotService.ChatBotService, undefined, (service) =>
      service.allowForRun(deliveryId, chosen.request.kind),
    );
    for (const other of approvals) {
      if (other === chosen || other.request.kind !== chosen.request.kind) continue;
      // One answered meanwhile elsewhere leaves the rest, and the chosen one, as they are.
      yield* pendingWrite({
        action: "approve",
        threadId: other.threadId,
        requestId: RuntimeRequestId.make(other.request.id),
      }).pipe(Effect.ignore);
    }
  }
  return {
    action,
    threadId: chosen.threadId,
    requestId: RuntimeRequestId.make(chosen.request.id),
    ...(feedback !== undefined && !takesFeedback
      ? { note: "This approval takes no feedback; it was declined without it." }
      : {}),
  };
});

const readGroupAi = Effect.fn("FwaiGroupAiTool.read")(function* (input: FwaiGroupAiToolInput) {
  if (input.action === "open_delivery") {
    const deliveryId = yield* need(input.deliveryId, "deliveryId", input.action);
    const { threadId } = yield* (yield* ChatBotBindings.ChatBotBindings).deliveryThread({
      deliveryId,
    });
    return { action: "open_delivery" as const, threadId };
  }
  return { action: "list" as const, list: yield* listWithRelay };
});

const writeGroupAi = Effect.fn("FwaiGroupAiTool.write")(function* (input: FwaiGroupAiToolInput) {
  const bindings = yield* ChatBotBindings.ChatBotBindings;
  switch (input.action) {
    case "bind": {
      const conversationId = yield* need(input.conversationId, "conversationId", "bind");
      const name = yield* need(input.name, "name", "bind");
      const thread =
        input.threadId !== undefined && input.projectId === undefined
          ? { kind: "existing" as const, threadId: input.threadId }
          : input.projectId !== undefined && input.threadId === undefined
            ? { kind: "new" as const, projectId: input.projectId }
            : undefined;
      if (thread === undefined) {
        return yield* invalid("`bind` needs `threadId` of an existing thread or `projectId`.");
      }
      const bot = yield* bindings
        .bind({
          conversationId,
          name,
          thread,
          ...(input.policy === undefined
            ? {}
            : { policy: mergedPolicy(DEFAULT_CHAT_BOT_POLICY, input.policy) }),
          ...(input.instructions === undefined ? {} : { instructions: input.instructions }),
          ...(input.instructionsPublic === undefined
            ? {}
            : { instructionsPublic: input.instructionsPublic }),
        })
        .pipe(Effect.mapError(bindFailure));
      return { action: "bind" as const, bot };
    }
    case "unbind": {
      const botId = yield* need(input.botId, "botId", "unbind");
      yield* bindings.unbind({ botId }).pipe(Effect.mapError(bindFailure));
      return { action: "unbind" as const, list: yield* list };
    }
    case "update":
    case "pause":
    case "resume": {
      const bot = yield* ownBot(yield* need(input.botId, "botId", input.action));
      if (input.action !== "update" && bot.status === "invalid") {
        return yield* invalid(
          "This AI's thread was archived or deleted, so it takes no requests; bind a thread to the group again instead.",
        );
      }
      const change =
        input.action === "update" ? updateChange(input) : { paused: input.action === "pause" };
      if (Object.keys(change).length === 0) {
        return yield* invalid("`update` needs a field to change.");
      }
      const groups = yield* throughClient({
        op: "update_bot",
        conversationId: bot.conversationId,
        botId: bot.id,
        change,
      });
      return { action: input.action, group: yield* firstGroup(groups) };
    }
    case "cancel_delivery":
    case "retry_delivery": {
      const deliveryId = yield* need(input.deliveryId, "deliveryId", input.action);
      const groups = yield* throughClient({
        op: input.action,
        conversationId: yield* deliveryGroup(input, deliveryId),
        deliveryId,
      });
      return { action: input.action, group: yield* firstGroup(groups) };
    }
    case "stop_chain": {
      const chainId = yield* need(input.chainId, "chainId", input.action);
      const groups = yield* throughClient({
        op: "stop_chain",
        conversationId: yield* chainGroup(input, chainId),
        chainId,
      });
      return { action: input.action, group: yield* firstGroup(groups) };
    }
    case "approve":
    case "approve_for_run":
    case "deny":
      return yield* answerApproval(input, input.action);
    default:
      return yield* readGroupAi(input);
  }
});

const SCHEDULE_OPS = {
  set_enabled: "schedule_enabled",
  confirm: "schedule_confirm",
  delete: "schedule_delete",
} as const;

const scheduleGroup = Effect.fn("FwaiGroupSchedulesTool.group")(function* (
  input: FwaiGroupSchedulesToolInput,
  botId: string,
) {
  if (input.conversationId !== undefined) return input.conversationId;
  const bot = (yield* botsState).bots.find((candidate) => candidate.id === botId);
  if (bot === undefined) {
    return yield* invalid("That AI is not this environment's; give `conversationId`.");
  }
  return bot.conversationId;
});

export const GROUP_TASK_EDIT_NOTE =
  "Changed here; the group's owner or an admin must confirm it again before it runs (see list).";

/** A task of an AI here, changed as `schedule_task` changes it; the hooks mirror it to the group. */
const editSchedule = Effect.fn("FwaiGroupSchedulesTool.edit")(function* (
  input: FwaiGroupSchedulesToolInput,
) {
  const scheduleId = yield* need(input.scheduleId, "scheduleId", "edit");
  if (input.prompt === undefined && input.title === undefined && input.schedule === undefined) {
    return yield* invalid("`edit` needs `prompt`, `title` or `schedule`.");
  }
  const groupTasks = yield* optional(
    ChatBotSchedules.ChatBotSchedules,
    new Set<string>() as ReadonlySet<string>,
    (schedules) => schedules.groupTaskIds,
  );
  if (!groupTasks.has(scheduleId)) {
    return yield* invalid(
      "Only a group task of an AI on this environment is edited here; the AI's own environment edits the others.",
    );
  }
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const service = yield* OrchestratorMcpService.OrchestratorMcpService;
  const task = yield* service.updateScheduledTask(scope, {
    scheduledTaskId: ScheduledTaskId.make(scheduleId),
    ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
    ...(input.title === undefined ? {} : { title: input.title }),
    ...(input.schedule === undefined ? {} : { schedule: input.schedule }),
  });
  return { action: "edit" as const, task, note: GROUP_TASK_EDIT_NOTE };
});

const groupSchedules = Effect.fn("FwaiGroupSchedulesTool.run")(function* (
  input: FwaiGroupSchedulesToolInput,
) {
  if (input.action === "edit") return yield* editSchedule(input);
  let groups: ReadonlyArray<FwaiGroupAiGroupView>;
  if (input.action === "list") {
    groups = yield* readGroups(
      input.conversationId === undefined ? yield* ownGroups : [input.conversationId],
    );
  } else {
    const botId = yield* need(input.botId, "botId", input.action);
    const scheduleId = yield* need(input.scheduleId, "scheduleId", input.action);
    const conversationId = yield* scheduleGroup(input, botId);
    const target = { conversationId, botId, scheduleId };
    switch (input.action) {
      case "set_enabled":
        groups = yield* throughClient({
          op: SCHEDULE_OPS.set_enabled,
          ...target,
          enabled: yield* need(input.enabled, "enabled", input.action),
        });
        break;
      case "confirm":
        groups = yield* throughClient({
          op: SCHEDULE_OPS.confirm,
          ...target,
          updatedAt: yield* need(input.updatedAt, "updatedAt", input.action),
        });
        break;
      default:
        groups = yield* throughClient({ op: SCHEDULE_OPS.delete, ...target });
    }
  }
  return {
    action: input.action,
    groups: groups.map((group) => ({
      conversationId: group.conversationId,
      bots: group.bots
        .filter((bot) => bot.status !== "removed")
        .map((bot) => ({ id: bot.id, name: bot.name })),
      schedules: group.schedules,
      ...(group.error === undefined ? {} : { error: group.error }),
    })),
  };
});

const READ_ACTIONS: ReadonlySet<string> = new Set(["list", "open_delivery"]);

export const layer = McpToolAccess.toLayer(GroupAiToolkit, {
  // Every action reads or changes the owner's AIs in their groups, never only this thread.
  [FWAI_GROUP_AI_TOOL]: McpToolAccess.either(
    (input) => READ_ACTIONS.has(input.action),
    McpToolAccess.reads(readGroupAi),
    McpToolAccess.writesEnvironment((input) => writeGroupAi(input)),
  ),
  [FWAI_GROUP_SCHEDULES_TOOL]: McpToolAccess.either(
    (input) => input.action === "list",
    McpToolAccess.reads(groupSchedules),
    McpToolAccess.writesEnvironment((input) => groupSchedules(input)),
  ),
});
