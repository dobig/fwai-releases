// fwai: what a thread that works for a colleague's request may not do (docs/user/personal-agent.md).
// It runs in Auto with the owner's authority, but its task came from someone else: it never lists or
// uses the owner's vault unless the owner allowed that entry, and it writes only to threads of the
// same request, so none of its work runs where these limits do not hold.
import { ThreadId, type VaultEntryId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { McpSchema } from "effect/ai";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { threadMarker } from "../../personalAgent/agentWorkMarker.ts";
import {
  descendsFromAgentWindow,
  projectedParentOf,
} from "../../personalAgent/agentWindowFamily.ts";
import { workThreadId } from "../../personalAgent/personalAgentPolicy.ts";
import type * as PersonalAgentService from "../../personalAgent/PersonalAgentService.ts";
import type * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as VaultService from "../../vault/VaultService.ts";
import type * as McpInvocationContext from "../McpInvocationContext.ts";
import { given } from "./argumentValues.ts";
import { isGroupChatCaller } from "./callerRun.ts";
import { threadIdsIn } from "./collaboratorGate.ts";
import { WorkVaultGranted } from "./modeCleared.ts";
import { ownerOwnCaller } from "./modeGate.ts";
import { resolveToolCall } from "./permissions/toolPermissions.ts";

export interface AgentWorkGateServices {
  readonly projections: Option.Option<ProjectionStore.ProjectionStoreV2["Service"]>;
  readonly scheduledTasks: Option.Option<ScheduledTaskService.ScheduledTaskService["Service"]>;
}

type Agents = Pick<
  PersonalAgentService.PersonalAgentService["Service"],
  "askForWork" | "workGranted"
>;
type Scope = McpInvocationContext.McpInvocationScope;
type Args = Readonly<Record<string, unknown>>;

const VAULT_REFUSAL =
  "This thread works for a colleague's request, so it cannot use your user's vault. If the work cannot go on without a credential, its own thread may ask your user: call request_secret there with the entry's exact `name`.";
const ENTRY_REFUSAL =
  "No vault entry this work may ask for has that name. Go on without it, or say in your result which credential is missing.";
const THREAD_REFUSAL =
  "This thread works for a colleague's request: it may change only threads of that same request, which are its own thread and what it started. Do the work here or in a task you delegate.";
const START_REFUSAL =
  "This thread works for a colleague's request, so it cannot start work this way. Use delegate_task, or a schedule bound to this thread.";
const LINK_REFUSAL =
  "This thread works for a colleague's request, so it cannot give work to linked threads or change links.";
const AGENT_REFUSAL =
  "This thread works for a colleague's request, so it cannot change your user's fwai Bot.";
const WINDOW_REFUSAL =
  "That thread works for a colleague's request, and only your user answers its requests, on the card above the message box. Tell them it waits; do not look into it or answer it.";
const ASKED_TEXT =
  "Your user was asked, on a card. This is not allowed yet. Do what else you can without it, then end your turn; you are continued in this thread once they answer. Do not ask again.";
const CLOSED_TEXT =
  "This request's work is finished or its request was closed, so nothing more can be asked for it.";
const UNKNOWN_TEXT = "Your user could not be asked just now. Go on without it, or try once more.";
const ALONE_TEXT =
  'To ask for full access, call this with only runtimeMode "full-access" and a `reason`.';

const text = (message: string) =>
  new McpSchema.CallToolResult({ isError: true, content: [{ type: "text", text: message }] });

const READS: ReadonlySet<string> = new Set(["reads", "readsHistory", "readsAsCaller"]);
const NESTING_MAX = 12;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

type ArgumentsByTool = Readonly<Record<string, ReadonlyArray<string>>>;

/** Arguments a tool also takes as JSON text of their object; every other string is only text. */
export const JSON_TEXT_ARGUMENTS: ArgumentsByTool = {
  delegate_task: ["target"],
  schedule_task: ["schedule"],
  fwai_group_schedules: ["schedule"],
};
/** Data a tool hands on as it is: what its keys are called means nothing here. */
const DATA_ARGUMENTS: ArgumentsByTool = {
  fwai_plugin_query: ["arguments"],
  fwai_plugin_call: ["arguments"],
  fwai_plugins: ["value", "manifest"],
  t3_thread_send: ["outputSchema"],
  t3_thread_launch: ["outputSchema"],
};

const parsed = (value: string): unknown => {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};

/** The arguments as the tool will read them, without the data it only hands on. */
const readArguments = (name: string, payload: unknown): Args => {
  if (!isRecord(payload)) return {};
  return Object.fromEntries(
    Object.entries(payload).flatMap(([key, value]) =>
      DATA_ARGUMENTS[name]?.includes(key) === true
        ? []
        : [
            [
              key,
              typeof value === "string" && JSON_TEXT_ARGUMENTS[name]?.includes(key) === true
                ? parsed(value)
                : value,
            ],
          ],
    ),
  );
};

/** Every value under `key`, at any depth; too deep to follow counts as one that cannot be read. */
const valuesOf = (value: unknown, key: string, depth = 0): ReadonlyArray<unknown> => {
  if (depth > NESTING_MAX) return [undefined];
  if (Array.isArray(value)) return value.flatMap((item) => valuesOf(item, key, depth + 1));
  if (!isRecord(value)) return [];
  return Object.entries(value).flatMap(([name, entry]) =>
    name === key ? (given(entry) ? [entry] : []) : valuesOf(entry, key, depth + 1),
  );
};

const trimmed = (value: unknown) => (typeof value === "string" ? value.trim() : undefined);

const readThread = Effect.fn("agentWorkGate.readThread")(function* (
  services: AgentWorkGateServices,
  threadId: string,
) {
  if (Option.isNone(services.projections)) return null;
  return yield* services.projections.value.getThreadRecords(ThreadId.make(threadId), []).pipe(
    Effect.map(({ thread }) => (thread.deletedAt === null ? thread : null)),
    Effect.orElseSucceed(() => null),
  );
});

/** Whether every thread named carries the caller's very marker; one not here does not. */
const sameRequest = Effect.fn("agentWorkGate.sameRequest")(function* (
  services: AgentWorkGateServices,
  caller: string,
  marker: string,
  threadIds: ReadonlyArray<string>,
) {
  for (const id of new Set(threadIds)) {
    if (id === caller) continue;
    const thread = yield* readThread(services, id);
    if (thread === null || threadMarker(thread) !== marker) return false;
  }
  return true;
});

/** The thread a named scheduled task is bound to now; null for none, or one that cannot be read. */
const boundThreadOf = Effect.fn("agentWorkGate.boundThreadOf")(function* (
  services: AgentWorkGateServices,
  taskId: string,
) {
  if (Option.isNone(services.scheduledTasks)) return null;
  const listed = yield* services.scheduledTasks.value.list().pipe(Effect.option);
  return Option.getOrUndefined(listed)?.tasks.find((task) => task.id === taskId)?.threadId ?? null;
});

/** Why a schedule call is refused: the task must be, and stay, bound to a thread of the request. */
const scheduleRefusal = Effect.fn("agentWorkGate.scheduleRefusal")(function* (
  args: Args,
  services: AgentWorkGateServices,
  caller: string,
  marker: string,
) {
  const taskId = trimmed(args.scheduledTaskId);
  if (taskId !== undefined) {
    const bound = yield* boundThreadOf(services, taskId);
    if (bound === null || !(yield* sameRequest(services, caller, marker, [bound]))) {
      return THREAD_REFUSAL;
    }
    return args.bindToCurrentThread === false ? START_REFUSAL : undefined;
  }
  if (args.bindToCurrentThread === false) return START_REFUSAL;
  if (!given(args.projectId)) return undefined;
  // Another project's task opens new threads there unless it is bound, which it cannot be.
  const thread = yield* readThread(services, caller);
  return thread !== null && trimmed(args.projectId) === thread.projectId
    ? undefined
    : START_REFUSAL;
});

const START_TOOLS: ReadonlySet<string> = new Set([
  "run_scheduled_task_now",
  "t3_workflow",
  "fwai_workflow_definitions",
  "fwai_thread_copy",
  // Only `import` gets here: a scan reads.
  "fwai_agent_sessions",
]);
const LINK_TOOLS: ReadonlySet<string> = new Set(["fwai_link_assign", "fwai_link_group"]);

/** Tools that act on threads, whose `environmentId` names where: elsewhere no marker holds. */
const actsOnThreads = (requires: ReadonlySet<string> | undefined) =>
  requires === undefined ||
  [...requires].some((id) => /^fwai\.(threads|tasks|attachments|schedules|worktrees)\./u.test(id));

/** The owner's own attended run in the request's own thread: the one caller that may ask. */
const mayAsk = (scope: Scope, marker: string) =>
  scope.thread?.threadId === workThreadId(marker) &&
  ownerOwnCaller(scope) &&
  scope.fwaiRun?.unattended !== true &&
  scope.fwaiRun?.modes?.interactionMode === "default";

const noteOf = (args: Args) => {
  const reason = trimmed(args.reason);
  return reason === undefined || reason === "" ? undefined : reason;
};

const ask = Effect.fn("agentWorkGate.ask")(function* (
  agents: Agents,
  marker: string,
  need: Parameters<Agents["askForWork"]>[1],
  args: Args,
) {
  const outcome = yield* agents.askForWork(marker, need, noteOf(args));
  return text(outcome === "asked" ? ASKED_TEXT : outcome === "closed" ? CLOSED_TEXT : UNKNOWN_TEXT);
});

/** Whether every `secretRef` in the call holds no vault value, or one the owner allowed. */
const refsAllowed = Effect.fn("agentWorkGate.refsAllowed")(function* (
  agents: Agents,
  marker: string,
  args: unknown,
) {
  const refs = valuesOf(args, "secretRef");
  if (refs.length === 0) return true;
  const secrets = yield* Effect.serviceOption(SecretRequests.SecretRequests);
  if (Option.isNone(secrets)) return false;
  for (const ref of refs) {
    if (typeof ref !== "string") return false;
    const entryId = yield* secrets.value.entryIdOfRef(ref.trim());
    if (entryId !== undefined && !(yield* agents.workGranted(marker, entryId))) return false;
  }
  return true;
});

/** The vault entry a marked thread names, in its own project; undefined where it may use none. */
const namedEntry = Effect.fn("agentWorkGate.namedEntry")(function* (
  services: AgentWorkGateServices,
  caller: string,
  name: string,
) {
  const vault = yield* Effect.serviceOption(VaultService.VaultService);
  const thread = yield* readThread(services, caller);
  if (Option.isNone(vault) || thread === null) return undefined;
  const lookup = yield* vault.value
    .findByName({ projectId: thread.projectId, name })
    .pipe(Effect.option);
  // One refusal for an unknown name, another project's and an ambiguous one: it tells none apart.
  return Option.isSome(lookup) && lookup.value.type === "ok" ? lookup.value.entry : undefined;
});

/** What a marked caller's call is refused with, or `undefined` for the gates behind this one. */
const workRefusal = Effect.fn("agentWorkGate.refusal")(function* (
  name: string,
  args: Args,
  scope: Scope,
  marker: string,
  services: AgentWorkGateServices,
  agents: Agents,
) {
  const caller = scope.thread!.threadId;
  if (name === "secret_list" || name === "fwai_vault") return text(VAULT_REFUSAL);
  if (!(yield* refsAllowed(agents, marker, args))) return text(VAULT_REFUSAL);
  const call = resolveToolCall(name, args);
  // A call the table does not cover counts as a write.
  if (call !== undefined && READS.has(call.access)) return undefined;
  if (LINK_TOOLS.has(name)) return text(LINK_REFUSAL);
  if (START_TOOLS.has(name)) return text(START_REFUSAL);
  if (name === "fwai_personal_agent") return text(AGENT_REFUSAL);
  if (
    actsOnThreads(call?.requires) &&
    valuesOf(args, "environmentId").some((id) => trimmed(id) !== scope.environmentId)
  ) {
    return text(THREAD_REFUSAL);
  }
  if (name === "schedule_task" || name === "delete_scheduled_task") {
    const refused = yield* scheduleRefusal(args, services, caller, marker);
    if (refused !== undefined) return text(refused);
  }
  if (!(yield* sameRequest(services, caller, marker, threadIdsIn(args)))) {
    return text(THREAD_REFUSAL);
  }
  return undefined;
});

/** Full access for the work thread itself, which only its owner can give. */
const asksFullAccess = (name: string, args: Args, scope: Scope, marker: string) =>
  name === "t3_thread_configure" &&
  args.runtimeMode === "full-access" &&
  (!given(args.threadId) || trimmed(args.threadId) === scope.thread?.threadId) &&
  scope.fwaiRun?.modes?.runtimeMode !== "full-access" &&
  (scope.runtimeModeCeiling === undefined || scope.runtimeModeCeiling === "full-access") &&
  mayAsk(scope, marker);

/**
 * Runs before the group chat, collaborator and mode gates. A marked caller's call is refused, turned
 * into a question to its owner, or left to them; and the agent's window and what it delegated never
 * reach a marked thread's own requests.
 */
export const agentWorkCall = Effect.fn("agentWorkGate.call")(function* <A, E, R>(
  name: string,
  payload: unknown,
  scope: Scope | undefined,
  services: AgentWorkGateServices,
  agents: Agents,
  handle: (payload: unknown) => Effect.Effect<A, E, R>,
) {
  const thread = scope?.thread;
  // A group chat run follows the group's rules first; its gate refuses what these would.
  if (scope === undefined || thread === undefined || isGroupChatCaller(scope)) {
    return yield* handle(payload);
  }
  const marker = scope.fwaiRun?.originAgentRequestId;
  if (marker === undefined) {
    if (name === "t3_pending_request") {
      for (const id of threadIdsIn(payload)) {
        const target = yield* readThread(services, id);
        if (
          target !== null &&
          threadMarker(target) !== undefined &&
          (yield* descendsFromAgentWindow(projectedParentOf(services.projections), thread.threadId))
        ) {
          return text(WINDOW_REFUSAL);
        }
      }
    }
    return yield* handle(payload);
  }
  const args = readArguments(name, payload);
  if (asksFullAccess(name, args, scope, marker)) {
    const others = Object.entries(args).filter(
      ([key, value]) => given(value) && !["runtimeMode", "threadId", "reason"].includes(key),
    );
    return others.length > 0
      ? text(ALONE_TEXT)
      : yield* ask(agents, marker, { kind: "full-access" }, args);
  }
  // A pasted value never reads the vault.
  if (name === "request_secret" && given(args.name) && !given(args.value)) {
    const entry = yield* namedEntry(services, thread.threadId, trimmed(args.name) ?? "");
    const allowed = (entryId: VaultEntryId) => agents.workGranted(marker, entryId);
    if (entry !== undefined && (yield* allowed(entry.id))) {
      return yield* handle(payload).pipe(Effect.provideService(WorkVaultGranted, true));
    }
    if (!mayAsk(scope, marker)) return text(VAULT_REFUSAL);
    if (entry === undefined) return text(ENTRY_REFUSAL);
    return yield* ask(
      agents,
      marker,
      { kind: "vault-use", entryId: entry.id, name: entry.name },
      args,
    );
  }
  const refused = yield* workRefusal(name, args, scope, marker, services, agents);
  return refused ?? (yield* handle(payload));
});
