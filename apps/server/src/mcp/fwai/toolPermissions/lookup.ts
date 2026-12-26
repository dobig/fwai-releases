// fwai: `fwai_tool_permissions` (the permissions design §7a): what a tool or action needs and what
// that means for the caller now, from the gates' own pure decisions so it cannot drift from them.
// What only a running call shows (an ended delivery, a named thread) is not seen, nor the relay's
// side of an ask: a bot's group cap and its owner's lend are enforced by the relay.
import {
  FWAI_PERMISSIONS,
  type FwaiPermissionId,
  fwaiPermissionDomain,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts";
import {
  agentFacingMcpText,
  agentMcpToolName,
  mcpToolNameResolver,
} from "@t3tools/shared/fwaiMcpNames";

import { GROUP_SCHEDULE_TOOLS } from "../../../chatBot/groupScheduleTools.ts";
import {
  type ChatBotEffectivePermissions,
  groupCallDecision,
  groupCallPermissions,
  groupSideCounts,
} from "../groupChatPermissions.ts";
import {
  GROUP_CHAT_REFUSAL,
  GROUP_RUN_NOW_CALLER_REFUSAL,
  GROUP_SCHEDULE_OWNER_REFUSAL,
  type GroupRunPlace,
  OWNER_ONLY_SCHEDULE_FIELDS,
  groupChatOffersTo,
  groupRunNowCallerRefused,
  ownerOnlySchedule,
  ownReach,
} from "../groupChatRules.ts";
import { botNeverPermission, botNeverRefusal } from "../permissions/botNever.ts";
import { argumentCallFacts } from "../permissions/callFacts.ts";
import { collaboratorMayCall, COLLABORATOR_PERMISSIONS } from "../permissions/collaboratorRole.ts";
import { CANNOT_ASK_TEXT, modeRefusalText } from "../permissions/modeDecision.ts";
import {
  type CallerRunModes,
  matrixCall,
  matrixDecision,
  noThreadCardText,
  opensSecretPrompt,
  staticModeFacts,
} from "../permissions/modeGateDecision.ts";
import { selfCutoffText, selfProtection } from "../permissions/selfProtection.ts";
import {
  type McpToolAccessClass,
  TOOL_PERMISSIONS,
  type ToolArgumentRule,
  type ToolCondition,
  callShapes,
  resolveToolCall,
  toolPermissionRule,
} from "../permissions/toolPermissions.ts";

export const FWAI_TOOL_PERMISSIONS_TOOL = "fwai_tool_permissions";

/** A permission for the caller: one it holds, may ask for (past the machine ceiling too), or not. */
type PermissionStatus = "held" | "requestable" | "aboveCeiling" | "notRequestable" | "notHeld";

/** How a call would go now: unasked, after the user's confirm card, refused for what it lacks, or not at all. */
type CallStatus = "runs" | "confirm" | "missing" | "refused";

interface Common {
  /** Tools this server leaves unregistered (peer links off, `run_on_local` outside the cloud). */
  readonly disabled: ReadonlySet<string>;
}

/** The caller as the gates see it. */
export type CallerView =
  | (Common & {
      readonly kind: "groupBot";
      readonly held: Pick<ChatBotEffectivePermissions, "chat" | "fwai" | "requestable" | "snoozed">;
      /** Its owner started the request (the gate's `groupRunHeld`), as `groupCallDecision` reads it. */
      readonly ownerAsked?: boolean | undefined;
      /** The administrator's ceiling here (`scope.runtimeModeCeiling`). */
      readonly broadestRuntimeMode?: RuntimeMode | undefined;
      /** Whether this run may ask its owner now (the gate's `runRequestable`). */
      readonly requestable: boolean;
      /** This environment's machine ceiling; approving past it adds to it. */
      readonly ceiling: ReadonlySet<FwaiPermissionId>;
      readonly runtimeMode: RuntimeMode | undefined;
      readonly interactionMode: ProviderInteractionMode | undefined;
      readonly unattended: boolean;
      /** The side chat's modes failed to read: the gate judges as plan mode with nobody there. */
      readonly modesUnreadable: boolean;
      readonly subagent: boolean;
      /** The delivery's own run, not a task or run its work started. */
      readonly mainRun: boolean;
      /** The request came from the group's scheduled task. */
      readonly scheduled: boolean;
      /** Whether the arguments reach past the bot's thread (the gate's `reachesElsewhere`). */
      readonly reachesElsewhere: (name: string, args: Record<string, unknown>) => boolean;
    })
  | (Common & {
      readonly kind: "owner" | "collaborator" | "client";
      /** `undefined` without modes to read (a thread that is gone); `unreadable` when reading failed. */
      readonly modes: CallerRunModes | "unreadable" | undefined;
      /** A delegated task or a run borrowing a client it did not start from. */
      readonly subagent: boolean;
      readonly broadestRuntimeMode: RuntimeMode | undefined;
      /** An external MCP client approved for reading only. */
      readonly readOnly: boolean;
      /** The run was started by a message from a client it may use (`originClientSessionId`). */
      readonly originClient: boolean;
      /** What self-protection compares the call with (selfProtection.ts). */
      readonly providerInstanceId: string | undefined;
      readonly environmentId: string;
      readonly cloudEnvironment: boolean;
    });

interface LookupRequest {
  readonly name: string;
  readonly action?: string | undefined;
  readonly arguments?: Readonly<Record<string, unknown>> | undefined;
}

interface PermissionEntry {
  readonly permission: FwaiPermissionId;
  readonly description: string;
  readonly highRisk: boolean;
  readonly status?: PermissionStatus;
  /** Its owner declined it until then: not to be asked for before. */
  readonly snoozedUntil?: string;
}

interface MoreWith {
  readonly argument?: string;
  readonly value?: string | boolean;
  /** For an object argument: any of these keys. */
  readonly keys?: ReadonlyArray<string>;
  /** For an array argument: listing any of these. */
  readonly includes?: ReadonlyArray<string>;
  /** A condition only the call itself shows, not an argument. */
  readonly when?: string;
  readonly permissions: ReadonlyArray<PermissionEntry>;
}

interface CallEntry {
  /** The actions this entry covers; absent for a tool without actions or a call without one. */
  readonly actions?: ReadonlyArray<string>;
  /** The enum argument and value it covers, for a tool whose permissions follow one. */
  readonly branch?: { readonly argument: string; readonly value: string };
  /** A tool that only reads unless given one of `fields`: which of the two this entry is. */
  readonly form?: { readonly kind: "read" | "write"; readonly fields: ReadonlyArray<string> };
  readonly permissions: ReadonlyArray<PermissionEntry>;
  readonly status: CallStatus;
  readonly reason?: string;
  readonly note?: string;
  /** What passing an argument adds, when the call was looked up without arguments. */
  readonly moreWith?: ReadonlyArray<MoreWith>;
}

export interface ToolEntry {
  readonly tool: string;
  readonly calls?: ReadonlyArray<CallEntry>;
  readonly note?: string;
  readonly error?: string;
}

const resolveTool = mcpToolNameResolver(Object.keys(TOOL_PERMISSIONS));

const isChat = (id: FwaiPermissionId) => fwaiPermissionDomain(id) === "chat";

/** How one call goes for the caller, and why its permissions stand as they do. */
interface Judged {
  readonly needed: ReadonlyArray<FwaiPermissionId>;
  readonly status: CallStatus;
  readonly reason?: string;
  readonly note?: string;
  /** Refused for what the caller is (no thread, read-only, no client): it holds none of it. */
  readonly callerCannot?: boolean;
  /** Permissions no ask can give this caller for this call. */
  readonly neverHere?: ReadonlySet<FwaiPermissionId>;
}

const COLLABORATOR_REFUSED =
  "Another account's run may not use this tool, or this action of it, in this environment.";
const READ_ONLY_CLIENT_REFUSED =
  "This tool changes the environment, and this MCP client was approved for read-only access.";
const THREAD_REQUIRED =
  "This tool acts as the calling thread, so it needs an agent running inside fwai; this MCP client has no thread.";
const NO_ORIGIN_CLIENT =
  "This call uses the client whose message started the run, and this run has none (an MCP client outside a thread, a scheduled task or a webhook).";
const NOT_OWNER_RUN = "Only the owner's own messages can use their client; this run is not one.";
const CANNOT_ASK_HERE =
  "This request cannot ask your owner for permissions: say in one line that you are not allowed to do that here.";
const SELF_NOTE = "This tool is always available.";
const OWNER_ONLY_FIELDS_NOTE = `Passing ${OWNER_ONLY_SCHEDULE_FIELDS.join(", ")} is refused here.`;

/** Refusals of the tool's declaration or handler, which run after every gate. */
export const DECLARATION_REFUSALS: ReadonlySet<string> = new Set([
  CANNOT_ASK_HERE,
  READ_ONLY_CLIENT_REFUSED,
  THREAD_REQUIRED,
  NO_ORIGIN_CLIENT,
  NOT_OWNER_RUN,
]);

/** Declarations whose checks refuse a read-only client (`McpToolAccess`'s writing callers). */
const READ_DECLARATIONS: ReadonlySet<McpToolAccessClass> = new Set([
  "reads",
  "readsHistory",
  "readsAsCaller",
]);

type OtherCaller = Exclude<CallerView, { readonly kind: "groupBot" }>;
type BotCaller = Extract<CallerView, { readonly kind: "groupBot" }>;

/** What the tool's declaration and handler refuse this caller before anything runs. */
const declarationRefusal = (
  caller: OtherCaller,
  access: McpToolAccessClass,
  side: string,
): string | undefined => {
  const threadless = caller.kind === "client";
  if (threadless && (access === "readsAsCaller" || access === "actsAsCaller")) {
    return THREAD_REQUIRED;
  }
  if (caller.readOnly && !READ_DECLARATIONS.has(access)) return READ_ONLY_CLIENT_REFUSED;
  if (side === "OC") {
    if (caller.kind === "collaborator") return NOT_OWNER_RUN;
    if (threadless || !caller.originClient) return NO_ORIGIN_CLIENT;
  }
  return undefined;
};

const placeOf = (caller: CallerView): GroupRunPlace =>
  caller.kind === "groupBot"
    ? { groupChat: true, subagent: caller.subagent, mainRun: caller.mainRun }
    : { groupChat: false, subagent: caller.subagent, mainRun: false };

/** The call's own facts, plus a runtime-only condition a `moreWith` hint asks about. */
const withFacts = (
  facts: ReadonlySet<ToolCondition>,
  extra: ReadonlySet<ToolCondition> | undefined,
): ReadonlySet<ToolCondition> =>
  extra === undefined || extra.size === 0 ? facts : new Set([...facts, ...extra]);

const judgeBot = (
  caller: BotCaller,
  name: string,
  args: Record<string, unknown>,
  extra?: ReadonlySet<ToolCondition>,
): Judged => {
  const facts = withFacts(argumentCallFacts(name, args), extra);
  const needed = groupCallPermissions(name, args, facts);
  const refused = (reason: string, more: Partial<Judged> = {}): Judged => ({
    needed,
    status: "refused",
    reason,
    ...more,
  });
  if (!groupChatOffersTo(name, placeOf(caller))) return refused(GROUP_CHAT_REFUSAL);
  if (GROUP_SCHEDULE_TOOLS.has(name)) {
    if (name === "schedule_task" && ownerOnlySchedule(args)) {
      const owner = [...(resolveToolCall(name, args, facts)?.requires ?? [])];
      return {
        needed: owner,
        status: "refused",
        reason: GROUP_SCHEDULE_OWNER_REFUSAL,
        neverHere: new Set(owner),
      };
    }
  } else {
    const never = botNeverPermission(name, args, facts);
    if (never !== undefined) return refused(botNeverRefusal(never));
  }
  if (name === "fwai_permission_request" && !caller.requestable) return refused(CANNOT_ASK_HERE);
  if (
    name === "run_scheduled_task_now" &&
    groupRunNowCallerRefused(placeOf(caller), caller.scheduled)
  ) {
    return refused(GROUP_RUN_NOW_CALLER_REFUSAL);
  }
  const decision = groupCallDecision({
    name,
    args,
    held: caller.held,
    runtimeMode: caller.runtimeMode,
    interactionMode: caller.modesUnreadable ? "plan" : caller.interactionMode,
    subagent: caller.subagent,
    unattended: caller.modesUnreadable || caller.unattended,
    reachesElsewhere: caller.reachesElsewhere(name, ownReach(name, args)),
    ownerAsked: caller.ownerAsked,
    broadestRuntimeMode: caller.broadestRuntimeMode,
    facts,
  });
  const note = name === "schedule_task" ? OWNER_ONLY_FIELDS_NOTE : undefined;
  const base = { needed, ...(note === undefined ? {} : { note }) };
  switch (decision.kind) {
    case "allow":
      return { ...base, status: "runs" };
    case "ask":
      return { ...base, status: "confirm" };
    case "denied":
      return { ...base, status: "missing" };
    case "refuse":
      return {
        ...base,
        status: "refused",
        reason: caller.modesUnreadable ? CANNOT_ASK_TEXT : decision.text,
      };
  }
};

const judgeOther = (
  caller: OtherCaller,
  name: string,
  args: Record<string, unknown>,
  extra?: ReadonlySet<ToolCondition>,
): Judged => {
  if (!groupChatOffersTo(name, placeOf(caller))) {
    const needed = [...(resolveToolCall(name, args)?.requires ?? [])];
    return { needed, status: "refused", reason: GROUP_CHAT_REFUSAL, callerCannot: true };
  }
  const guarded = selfProtection(name, args, {
    providerInstanceId: caller.providerInstanceId,
    environmentId: caller.environmentId,
    cloudEnvironment: caller.cloudEnvironment,
  });
  const facts = withFacts(staticModeFacts(name, args, guarded), extra);
  const resolved = resolveToolCall(name, args, facts);
  const needed = [...(resolved?.requires ?? [])];
  const refused = (reason: string, callerCannot = false): Judged => ({
    needed,
    status: "refused",
    reason,
    ...(callerCannot ? { callerCannot } : {}),
  });
  if (caller.kind === "collaborator" && !collaboratorMayCall(name, args, facts)) {
    const lacks = needed.some((id) => !COLLABORATOR_PERMISSIONS.has(id));
    return lacks ? { needed, status: "missing" } : refused(COLLABORATOR_REFUSED, true);
  }
  if (guarded?.kind === "refuse")
    return refused(selfCutoffText(agentMcpToolName(name), guarded.cutsOff));
  const readOnlyClient = caller.kind === "client" && caller.readOnly;
  const call = matrixCall(name, args, facts, { subagent: caller.subagent, readOnlyClient });
  const matrix =
    call === undefined
      ? undefined
      : matrixDecision(call, caller.modes, {
          subagent: caller.subagent,
          broadestRuntimeMode: caller.broadestRuntimeMode,
        });
  if (matrix === "unreadable") return refused(CANNOT_ASK_TEXT);
  if (matrix?.decision.kind === "refuse") {
    return refused(
      modeRefusalText(name, matrix.decision.reason, {
        modes: matrix.modes,
        row: matrix.call.row,
        readOnlyClient,
        broadestRuntimeMode: caller.broadestRuntimeMode,
      }),
      readOnlyClient,
    );
  }
  const confirms = matrix?.decision.kind === "confirm" && !opensSecretPrompt(name, args);
  // An MCP client with no thread has nowhere to show a confirm card.
  if (confirms && caller.kind === "client") return refused(noThreadCardText(matrix.call.row), true);
  const declared =
    resolved === undefined ? undefined : declarationRefusal(caller, resolved.access, resolved.side);
  if (declared !== undefined) return refused(declared, true);
  return { needed, status: confirms ? "confirm" : "runs" };
};

const judge = (
  caller: CallerView,
  name: string,
  args: Record<string, unknown>,
  extra?: ReadonlySet<ToolCondition>,
): Judged =>
  caller.kind === "groupBot"
    ? judgeBot(caller, name, args, extra)
    : judgeOther(caller, name, args, extra);

/** A run that may ask, whose owner declined `id` for a while: only the snooze keeps it from asking. */
const snoozedBlocks = (caller: CallerView & { readonly kind: "groupBot" }, id: FwaiPermissionId) =>
  caller.requestable && caller.held.snoozed?.has(id) === true;

const permissionStatus = (
  caller: CallerView,
  name: string,
  judged: Judged,
  id: FwaiPermissionId,
): PermissionStatus | undefined => {
  switch (caller.kind) {
    case "owner":
      return undefined;
    case "client":
      return judged.callerCannot === true ? "notHeld" : "held";
    case "collaborator":
      return COLLABORATOR_PERMISSIONS.has(id) && judged.callerCannot !== true ? "held" : "notHeld";
    case "groupBot": {
      const spec = FWAI_PERMISSIONS[id];
      if (spec.bot === "never" || judged.neverHere?.has(id) === true) return "notRequestable";
      if (!groupSideCounts(name, id)) return "notRequestable";
      if (spec.bot === "always") return "held";
      const held = isChat(id)
        ? (caller.held.chat as ReadonlySet<string>).has(id)
        : caller.held.fwai.has(id);
      if (held) return "held";
      if (!caller.requestable || snoozedBlocks(caller, id)) return "notRequestable";
      return fwaiPermissionDomain(id) === "fwai" && !caller.ceiling.has(id)
        ? "aboveCeiling"
        : "requestable";
    }
  }
};

const entryOf = (
  caller: CallerView,
  name: string,
  judged: Judged,
  id: FwaiPermissionId,
): PermissionEntry => {
  const spec = FWAI_PERMISSIONS[id];
  const status = permissionStatus(caller, name, judged, id);
  // Attached only when the snooze is what makes it notRequestable, not a rule or the run.
  const snoozedUntil =
    caller.kind === "groupBot" &&
    status === "notRequestable" &&
    permissionStatus(
      { ...caller, held: { ...caller.held, snoozed: new Map() } },
      name,
      judged,
      id,
    ) !== "notRequestable"
      ? caller.held.snoozed?.get(id)
      : undefined;
  return {
    permission: id,
    description: spec.description,
    highRisk: "high" in spec && spec.high === true,
    ...(status === undefined ? {} : { status }),
    ...(snoozedUntil === undefined ? {} : { snoozedUntil }),
  };
};

/** A value that makes the argument rule match, to see what the call needs with it. */
const sampleArgs = (rule: ToolArgumentRule): Record<string, unknown> => {
  if (rule.nestedKey !== undefined) {
    return rule.argument === "*"
      ? { [rule.nestedKey]: "x" }
      : { [rule.argument]: { [rule.nestedKey]: "x" } };
  }
  if (rule.keys !== undefined) {
    return rule.argument === "*"
      ? { [rule.keys[0]!]: true }
      : { [rule.argument]: { [rule.keys[0]!]: true } };
  }
  if (rule.includes !== undefined) return { [rule.argument]: [rule.includes[0]!] };
  return { [rule.argument]: rule.equals ?? "x" };
};

/** What a runtime-only condition means, for the agent. */
const CONDITION_TEXT: Readonly<Record<ToolCondition, string>> = {
  "gateway.notConnected": "while the gateway is not connected (signing in as your account)",
  "thread.runtimeModeWidens": "when the call raises a thread's run mode",
  "settings.resetWidensProject": "when it resets a project's settings back to the environment's",
  "call.cutsOffCaller": "when the call would cut off what this run depends on",
};

const neededOf = (caller: CallerView, name: string, args: Record<string, unknown>) =>
  judge(caller, name, args).needed;

/** What an argument or condition the call was looked up without would add, for this action. */
const moreWithFor = (
  caller: CallerView,
  name: string,
  args: Record<string, unknown>,
  needed: ReadonlySet<FwaiPermissionId>,
  readFields: ReadonlySet<string>,
): ReadonlyArray<MoreWith> | undefined => {
  const rule = toolPermissionRule(name);
  if (rule === undefined) return undefined;
  const action =
    typeof args.action === "string"
      ? args.action
      : rule.actions === undefined
        ? undefined
        : rule.defaultAction;
  const applies = (actions: ReadonlyArray<string> | undefined) =>
    actions === undefined || (action !== undefined && actions.includes(action));
  const entries = (
    added: ReadonlyArray<FwaiPermissionId>,
    withArgs: Record<string, unknown>,
    extra?: ReadonlySet<ToolCondition>,
  ) => {
    const judged = judge(caller, name, withArgs, extra);
    return added.map((id) => entryOf(caller, name, judged, id));
  };
  const more: Array<MoreWith> = [];
  if (caller.kind === "groupBot" && GROUP_SCHEDULE_TOOLS.has(name)) {
    // The group's own tasks: only turning one off is managing it.
    if (name === "schedule_task" && action === "save") {
      const off = { ...args, scheduledTaskId: "x", enabled: false };
      const added = neededOf(caller, name, off).filter((id) => !needed.has(id));
      if (added.length > 0) {
        more.push({
          argument: "enabled",
          value: false,
          when: "with scheduledTaskId and nothing else changed (turning a task off)",
          permissions: entries(added, off),
        });
      }
    }
    return more.length === 0 ? undefined : more;
  }
  for (const argument of rule.arguments ?? []) {
    if (!applies(argument.actions)) continue;
    if (
      argument.argument !== "*" &&
      (args[argument.argument] !== undefined || readFields.has(argument.argument))
    ) {
      continue;
    }
    const withArgs = { ...args, ...sampleArgs(argument) };
    const added = (
      resolveToolCall(name, withArgs) === undefined
        ? argument.requires
        : neededOf(caller, name, withArgs)
    ).filter((id) => !needed.has(id));
    if (added.length === 0) continue;
    const shown = argument.nestedKey ?? argument.argument;
    more.push({
      // A rule on the top-level fields names them in `keys`, never a bare "*".
      ...(shown === "*" ? {} : { argument: shown }),
      ...(argument.equals === undefined ? {} : { value: argument.equals }),
      ...(argument.keys === undefined ? {} : { keys: argument.keys }),
      ...(argument.includes === undefined ? {} : { includes: argument.includes }),
      permissions: entries(added, withArgs),
    });
  }
  // A read form changes nothing, so no condition of a write applies to it.
  for (const condition of readFields.size > 0 ? [] : (rule.conditions ?? [])) {
    if (!applies(condition.actions)) continue;
    const added = condition.requires.filter((id) => !needed.has(id));
    if (added.length === 0) continue;
    more.push({
      when: CONDITION_TEXT[condition.when],
      permissions: entries(added, args, new Set([condition.when])),
    });
  }
  return more.length === 0 ? undefined : more;
};

const callEntry = (
  caller: CallerView,
  name: string,
  args: Record<string, unknown>,
  withArguments: boolean,
): Omit<CallEntry, "actions"> | undefined => {
  if (resolveToolCall(name, args) === undefined) return undefined;
  const self = name === FWAI_TOOL_PERMISSIONS_TOOL;
  const judged: Judged = self
    ? {
        needed: [...(resolveToolCall(name, args)?.requires ?? [])],
        status: "runs",
        note: SELF_NOTE,
      }
    : judge(caller, name, args);
  const rule = toolPermissionRule(name);
  const branchArgument = rule?.branch?.argument;
  const branchValue =
    branchArgument === undefined
      ? undefined
      : typeof args[branchArgument] === "string"
        ? (args[branchArgument] as string)
        : rule?.branch?.absent;
  const readsWithout = rule?.readsWithout;
  const form =
    readsWithout === undefined
      ? undefined
      : {
          kind: readsWithout.arguments.some((field) => args[field] !== undefined)
            ? ("write" as const)
            : ("read" as const),
          fields: readsWithout.arguments,
        };
  const moreWith = withArguments
    ? undefined
    : moreWithFor(
        caller,
        name,
        args,
        new Set(judged.needed),
        new Set(form?.kind === "read" ? form.fields : []),
      );
  return {
    ...(branchArgument === undefined || branchValue === undefined
      ? {}
      : { branch: { argument: branchArgument, value: branchValue } }),
    ...(form === undefined ? {} : { form }),
    permissions: judged.needed.map((id) => entryOf(caller, name, judged, id)),
    status: judged.status,
    ...(judged.reason === undefined ? {} : { reason: judged.reason }),
    ...(judged.note === undefined ? {} : { note: judged.note }),
    ...(moreWith === undefined ? {} : { moreWith }),
  };
};

const TOOL_CALL_NOTE =
  "It also needs everything the tool it calls needs: look that tool up as well.";

/** The call shapes to answer for: the one asked about, else every action, read and write form. */
const shapesFor = (name: string, request: LookupRequest, given: Record<string, unknown>) => {
  if (request.action !== undefined || Object.keys(given).length > 0) {
    return [{ ...given, ...(request.action === undefined ? {} : { action: request.action }) }];
  }
  const shapes = callShapes(name);
  const readsWithout = toolPermissionRule(name)?.readsWithout;
  if (readsWithout === undefined) return shapes;
  const [field] = readsWithout.arguments;
  return shapes.flatMap((shape) => [shape, { ...shape, [field!]: {} }]);
};

/** One tool's answer: per action, actions with the same answer together. */
export const lookupTool = (caller: CallerView, request: LookupRequest): ToolEntry => {
  const name = resolveTool(request.name.trim());
  if (name === undefined) {
    return {
      tool: request.name,
      error: "No tool has this name here. Use the name as your tool list or tool_search shows it.",
    };
  }
  const tool = agentMcpToolName(name);
  const rule = toolPermissionRule(name)!;
  if (rule.outsideIam === true || caller.disabled.has(name)) {
    return { tool, error: "This tool is not available here." };
  }
  const given = request.arguments ?? {};
  const withArguments = Object.keys(given).length > 0;
  const groups: Array<{
    readonly entry: Omit<CallEntry, "actions">;
    readonly actions: Array<string>;
  }> = [];
  const byAnswer = new Map<string, (typeof groups)[number]>();
  for (const args of shapesFor(name, request, given)) {
    const entry = callEntry(caller, name, args, withArguments);
    if (entry === undefined) {
      const actions = Object.keys(rule.actions ?? {});
      return {
        tool,
        error:
          actions.length > 0
            ? `Not a call this tool takes. Its actions: ${actions.join(", ")}.`
            : "Not a call this tool takes: check its arguments against its schema.",
      };
    }
    const action = typeof args.action === "string" ? args.action : undefined;
    const key = JSON.stringify(entry);
    const same = byAnswer.get(key);
    if (same !== undefined && action !== undefined && same.actions.length > 0) {
      same.actions.push(action);
      continue;
    }
    const group = { entry, actions: action === undefined ? [] : [action] };
    byAnswer.set(key, group);
    groups.push(group);
  }
  return {
    tool,
    calls: groups.map(({ entry, actions }) =>
      actions.length === 0 ? entry : { actions, ...entry },
    ),
    ...(rule.forwards === true ? { note: TOOL_CALL_NOTE } : {}),
  };
};

const BOT_HINT =
  "Ask your owner for every permission marked requestable or aboveCeiling that this request needs, in one fwai_permission_request (aboveCeiling: approving it also raises this environment's ceiling). notRequestable ones cannot be asked for here (snoozedUntil: your owner declined it until then, so a call that needs it cannot run before then and its other permissions are not worth asking for).";
const BOT_CANNOT_ASK_HINT = "This request cannot ask your owner for permissions.";

/** Agents see internal tool names as theirs (`fwai_code_*`), in every text. */
const facing = <A extends { readonly reason?: string; readonly note?: string }>(entry: A): A => ({
  ...entry,
  ...(entry.reason === undefined ? {} : { reason: agentFacingMcpText(entry.reason) }),
  ...(entry.note === undefined ? {} : { note: agentFacingMcpText(entry.note) }),
});

export const lookupTools = (caller: CallerView, requests: ReadonlyArray<LookupRequest>) => ({
  caller: caller.kind,
  ...(caller.kind === "groupBot"
    ? {
        requestable: caller.requestable,
        hint: agentFacingMcpText(caller.requestable ? BOT_HINT : BOT_CANNOT_ASK_HINT),
      }
    : {}),
  tools: requests.map((request) => {
    const entry = facing(lookupTool(caller, request));
    return entry.calls === undefined ? entry : { ...entry, calls: entry.calls.map(facing) };
  }),
});
