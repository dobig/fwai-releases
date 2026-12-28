// fwai: how a call the caller may make runs in its modes (the permissions design §7d): unasked, after
// the owner's confirm card, or not at all. Pure; the gate (modeGate.ts) reads the modes and acts.
// Applies to every principal after its own permission check. fwai's MCP tools are pre-approved in
// every provider's harness, so this is the only place their run mode counts.
import {
  FWAI_PERMISSIONS,
  type FwaiPermissionId,
  type FwaiPermissionSpec,
  fwaiPermissionDomain,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts";
import { FWAI_RUN_ON_LOCAL_TOOL, agentMcpToolName } from "@t3tools/shared/fwaiMcpNames";

import { given } from "../argumentValues.ts";
import { type McpToolAccessClass, type ToolCondition, resolveToolCall } from "./toolPermissions.ts";

/** A row of the §7d matrix. */
export type ModeRow =
  | "read"
  | "sensitiveRead"
  | "output"
  | "subagents"
  | "browserDevice"
  | "threadWrite"
  | "forgeWrite"
  | "forgeMerge"
  | "environmentWrite"
  | "secretUse"
  | "pluginDataWrite"
  | "pluginToolCall"
  | "ownerWork"
  | "chatSend"
  | "chatClearSocial"
  | "accountWrite"
  | "approveForOthers"
  | "issueIdentity"
  | "runOnLocal";

export const MODE_ROWS: ReadonlyArray<ModeRow> = [
  "read",
  "sensitiveRead",
  "output",
  "subagents",
  "browserDevice",
  "threadWrite",
  "forgeWrite",
  "forgeMerge",
  "environmentWrite",
  "secretUse",
  "pluginDataWrite",
  "pluginToolCall",
  "ownerWork",
  "chatSend",
  "chatClearSocial",
  "accountWrite",
  "approveForOthers",
  "issueIdentity",
  "runOnLocal",
];

/** How a call runs: ✅ `allow`, 🟨 `confirm` (a card per call), ❌ `refuse`. */
export type ModeDecision =
  | { readonly kind: "allow" }
  | { readonly kind: "confirm" }
  | { readonly kind: "refuse"; readonly reason: ModeRefusal };

/** Why a call is refused for its modes, for the text the agent gets. */
export type ModeRefusal = "plan" | "unattended" | "belowBroadest";

export interface ModeCall {
  readonly row: ModeRow;
  /** Everything the call needs, as the permission table resolved it. */
  readonly permissions: ReadonlyArray<FwaiPermissionId>;
  /** In the §7c set full access still confirms: 🔑, ⚙, exposing, irreversible, social, ⏻. */
  readonly confirmsUnderFullAccess: boolean;
  /** Runs on the desktop host's channel (H) and changes something there. */
  readonly hostWrite: boolean;
  /** Touches the owner's account or the client that started the turn. */
  readonly accountOrClient: boolean;
}

const READ_ACCESS: ReadonlySet<McpToolAccessClass> = new Set([
  "reads",
  "readsHistory",
  "readsAsCaller",
]);
/** Declarations that only answer the caller: output there is never a write. */
const OUTPUT_ACCESS: ReadonlySet<McpToolAccessClass> = new Set([...READ_ACCESS, "actsAsCaller"]);
const OUTPUT: ReadonlySet<FwaiPermissionId> = new Set<FwaiPermissionId>([
  "fwai.tools.discover",
  "fwai.output.reply",
  "fwai.output.render",
]);
const SUBAGENTS: ReadonlySet<FwaiPermissionId> = new Set<FwaiPermissionId>([
  "fwai.tasks.create",
  "fwai.tasks.get",
  "fwai.tasks.cancel",
]);
const BROWSER_DEVICE = /^fwai\.(browser|devices)\./u;
const FORGE = /^fwai\.(pulls|issues|ci)\./u;
/**
 * Work on threads only: `fwai.threads.*`, the caller's own thread moving to a worktree, and its
 * attachments. Anything else a call adds (secrets, settings, schedules, providers) is the
 * environment's.
 */
const threadPermission = (id: FwaiPermissionId) =>
  id.startsWith("fwai.threads.") ||
  id === "fwai.worktrees.handoff" ||
  id === "fwai.attachments.send";

/** Actions that only take back or turn down: never a 🔑 or ⏻ card (the catalog's flags). */
const NARROWING_ACTIONS: ReadonlySet<string> = new Set([
  "deny",
  "reject",
  "reject_org_request",
  "dismiss",
  "revoke",
  "abort",
  "cancel",
  "withdraw",
  "decline",
]);

/** Answers that turn the request down: only these two tools' decisions, nothing else's. */
const NARROWING_DECISIONS: Readonly<
  Record<string, { readonly action: string; readonly decision: string }>
> = {
  fwai_vault: { action: "answer_approval", decision: "deny" },
  fwai_personal_agent: { action: "decide_request", decision: "reject" },
};

/**
 * 🔑 permissions that issue a credential (a pairing, invite or guest link, a webhook's secret
 * URL) rather than answer someone's request: their own row, still carded in full access.
 */
const ISSUING: ReadonlySet<FwaiPermissionId> = new Set<FwaiPermissionId>([
  "fwai.pairing.create",
  "fwai.schedules.webhook",
]);

/**
 * Writes of a 🔑 permission that approve nobody: they follow their own row. Blocking a colleague,
 * turning a group task on or off or deleting it, and turning Connect on or off.
 */
const NOT_APPROVING: Readonly<Record<string, ReadonlySet<string>>> = {
  fwai_personal_agent: new Set(["block", "unblock"]),
  fwai_group_schedules: new Set(["set_enabled", "delete"]),
  fwai_connect: new Set(["enable", "disconnect"]),
};

const spec = (id: FwaiPermissionId): FwaiPermissionSpec => FWAI_PERMISSIONS[id];

const accountOrClientPermission = (id: FwaiPermissionId) => {
  const domain = fwaiPermissionDomain(id);
  return domain === "account" || domain === "client";
};

/** A call that approves something for someone else (🔑), not one that only takes back. */
const approvesForOthers = (
  name: string,
  args: Readonly<Record<string, unknown>>,
  action: string | undefined,
) => {
  if (action !== undefined && NARROWING_ACTIONS.has(action)) return false;
  if (action !== undefined && NOT_APPROVING[name]?.has(action) === true) return false;
  const narrowingDecision = NARROWING_DECISIONS[name];
  if (
    narrowingDecision !== undefined &&
    action === narrowingDecision.action &&
    args.decision === narrowingDecision.decision
  ) {
    return false;
  }
  // Cancelling one's own request to the personal agent.
  if (name === "fwai_agent_request" && given(args.cancelRequestId)) return false;
  return true;
};

/**
 * The call's row and flags; `undefined` for a call the permission table does not cover (its
 * permission check refuses it, or for the owner's own runs the handler rejects its arguments).
 */
export const modeCall = (
  name: string,
  args: Readonly<Record<string, unknown>>,
  facts?: ReadonlySet<ToolCondition>,
): ModeCall | undefined => {
  const resolved = resolveToolCall(name, args, facts);
  if (resolved === undefined) return undefined;
  const { access, side } = resolved;
  const permissions = [...resolved.requires];
  const action = typeof args.action === "string" ? args.action : undefined;
  const narrowing = action !== undefined && NARROWING_ACTIONS.has(action);
  const read = READ_ACCESS.has(access);
  const accountOrClient = permissions.some(accountOrClientPermission);
  const write = !read;
  const flagged = (flag: keyof FwaiPermissionSpec) =>
    permissions.some((id) => spec(id)[flag] === true);
  const identity = write && flagged("identity") && approvesForOthers(name, args, action);
  const issuing =
    identity && permissions.every((id) => spec(id).identity !== true || ISSUING.has(id));
  const approving = identity && !issuing;
  const confirmsUnderFullAccess =
    write &&
    (identity ||
      flagged("persistent") ||
      flagged("exposes") ||
      flagged("irreversible") ||
      permissions.includes("account.chat.social") ||
      (!narrowing && facts?.has("call.cutsOffCaller") === true));
  const row = ((): ModeRow => {
    if (name === FWAI_RUN_ON_LOCAL_TOOL) return "runOnLocal";
    // An entry the owner saved for this; a pasted value or a new secret is not one.
    if (name === "request_secret" && given(args.name) && !given(args.value)) {
      return "secretUse";
    }
    if (OUTPUT_ACCESS.has(access) && permissions.every((id) => OUTPUT.has(id))) return "output";
    if (read) return flagged("sensitiveRead") ? "sensitiveRead" : "read";
    // Only defining workflows is the owner's work row; running them is an environment write.
    if (permissions.includes("fwai.workflows.define")) return "ownerWork";
    if (permissions.includes("account.chat.clear") || permissions.includes("account.chat.social")) {
      return "chatClearSocial";
    }
    if (approving) return "approveForOthers";
    if (issuing) return "issueIdentity";
    if (permissions.includes("account.chat.send")) return "chatSend";
    if (accountOrClient) return "accountWrite";
    if (permissions.every((id) => SUBAGENTS.has(id) || OUTPUT.has(id))) return "subagents";
    if (permissions.every((id) => BROWSER_DEVICE.test(id))) return "browserDevice";
    if (permissions.every((id) => FORGE.test(id))) {
      return permissions.includes("fwai.pulls.merge") ? "forgeMerge" : "forgeWrite";
    }
    if (permissions.every(threadPermission)) return "threadWrite";
    if (permissions.every((id) => id === "fwai.plugins.tools.call")) return "pluginToolCall";
    if (permissions.every((id) => id === "fwai.plugins.data.write")) return "pluginDataWrite";
    return "environmentWrite";
  })();
  return {
    row,
    permissions,
    confirmsUnderFullAccess,
    hostWrite: side === "H" && write,
    accountOrClient,
  };
};

/** Rows plan mode runs: reads that are not sensitive, pure output and subagents. */
const PLAN_ROWS: ReadonlySet<ModeRow> = new Set(["read", "output", "subagents"]);

/** The §7d cell for each runtime mode below full access: supervised, auto-accept-edits, auto. */
const BELOW_FULL_ACCESS: Readonly<Record<ModeRow, "allow" | "confirm" | "refuse">> = {
  read: "allow",
  sensitiveRead: "confirm",
  output: "allow",
  subagents: "allow",
  browserDevice: "confirm",
  threadWrite: "confirm",
  forgeWrite: "confirm",
  forgeMerge: "confirm",
  environmentWrite: "confirm",
  secretUse: "confirm",
  pluginDataWrite: "confirm",
  // The owner approved these tools at install for use without asking, unattended runs too.
  pluginToolCall: "allow",
  ownerWork: "refuse",
  chatSend: "confirm",
  chatClearSocial: "confirm",
  accountWrite: "confirm",
  approveForOthers: "confirm",
  issueIdentity: "confirm",
  runOnLocal: "confirm",
};

/** Auto (`auto`) runs what stays in the thread and its repository, and plugin data, unasked. */
const AUTO_ALLOWS: ReadonlySet<ModeRow> = new Set([
  "sensitiveRead",
  "browserDevice",
  "threadWrite",
  "forgeWrite",
  "pluginDataWrite",
]);

/** Full access confirms only these rows, and the §7c set. */
const FULL_ACCESS_CONFIRMS: ReadonlySet<ModeRow> = new Set([
  "ownerWork",
  "chatClearSocial",
  "approveForOthers",
  "issueIdentity",
]);

export const RUNTIME_MODE_ORDER: ReadonlyArray<RuntimeMode> = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];

const runtimeModeRank = (mode: RuntimeMode) => RUNTIME_MODE_ORDER.indexOf(mode);

export interface CallerModes {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

export interface ModeDecisionInput {
  readonly interactionMode: ProviderInteractionMode;
  /** The caller's runtime mode, under every ceiling it runs below. */
  readonly runtimeMode: RuntimeMode;
  /** A scheduled task's or webhook's run: nobody is there to answer a card. */
  readonly unattended: boolean;
  /** A delegated task, not the run a person started. */
  readonly subagent: boolean;
  /**
   * The owner's own run: no other account, group chat, outside client or fencing link in it. Only
   * such a run uses a vault entry unasked in Auto; absent counts as not.
   */
  readonly ownerOwnRun?: boolean | undefined;
  /** The broadest mode a thread may run in here (an administrator's ceiling); full access by default. */
  readonly broadestRuntimeMode?: RuntimeMode | undefined;
  readonly call: ModeCall;
}

/** The §7d cell, then the unattended rule (§6a item 8). */
export const modeDecision = (input: ModeDecisionInput): ModeDecision => {
  const { call } = input;
  // §6a item 11: a delegated task's every call on the account or the client is confirmed.
  const subagentAccount = input.subagent && call.accountOrClient && call.row !== "runOnLocal";
  const cell = ((): ModeDecision => {
    if (input.interactionMode === "plan") {
      // Never more in plan mode than in any other: a task's account calls are confirmed there.
      return PLAN_ROWS.has(call.row) && !subagentAccount ? { kind: "allow" } : refuse("plan");
    }
    if (subagentAccount) return { kind: "confirm" };
    const broadest = input.broadestRuntimeMode ?? "full-access";
    if (call.row === "ownerWork") {
      return runtimeModeRank(input.runtimeMode) >= runtimeModeRank(broadest)
        ? { kind: "confirm" }
        : refuse("belowBroadest");
    }
    if (input.runtimeMode === "full-access") {
      return FULL_ACCESS_CONFIRMS.has(call.row) || call.confirmsUnderFullAccess
        ? { kind: "confirm" }
        : { kind: "allow" };
    }
    const below = BELOW_FULL_ACCESS[call.row];
    if (below === "refuse") return refuse("belowBroadest");
    // What full access confirms, no narrower mode runs unasked.
    if (call.confirmsUnderFullAccess) return { kind: "confirm" };
    if (input.runtimeMode === "auto" && call.row === "secretUse" && input.ownerOwnRun === true) {
      return { kind: "allow" };
    }
    if (input.runtimeMode === "auto" && AUTO_ALLOWS.has(call.row)) return { kind: "allow" };
    return { kind: below };
  })();
  if (!input.unattended) return cell;
  return cell.kind === "confirm" ? refuse("unattended") : cell;
};

const refuse = (reason: ModeRefusal): ModeDecision => ({ kind: "refuse", reason });

const toolText = (name: string) => agentMcpToolName(name);

export interface ModeRefusalContext {
  readonly modes: CallerModes;
  /** The call's row, which words a plan-mode refusal. */
  readonly row?: ModeRow | undefined;
  /** An external MCP client approved for reading only (its plan column). */
  readonly readOnlyClient?: boolean | undefined;
  /** The broadest mode a thread may run in here. */
  readonly broadestRuntimeMode?: RuntimeMode | undefined;
}

/** What the agent is told when its modes refuse the call. */
export const modeRefusalText = (name: string, reason: ModeRefusal, context: ModeRefusalContext) => {
  const { modes } = context;
  switch (reason) {
    case "plan":
      if (context.readOnlyClient === true) {
        return `This MCP client has read-only access, which does not cover ${toolText(name)} here, so it was not done. Ask the user to do it themselves.`;
      }
      if (context.row === "sensitiveRead") {
        return `This run is in plan mode, which does not read sensitive data such as credentials, the vault or other sessions: ${toolText(name)} was not done. Plan without it.`;
      }
      if (context.row === "read" || context.row === "output" || context.row === "subagents") {
        return `This run is a delegated task in plan mode, which cannot use the user's account or client: ${toolText(name)} was not done. Plan without it.`;
      }
      return `This run is in plan mode, which only reads and plans: ${toolText(name)} would change something, so it was not done. Put it in your plan instead; it can run once the user leaves plan mode.`;
    case "unattended":
      return `A run started by a scheduled task or webhook cannot do this: ${toolText(name)} needs a person to confirm it here, and nobody is there. It was not done. Say so in your result; do not try another way to do it.`;
    case "belowBroadest":
      return `Only a run in ${context.broadestRuntimeMode ?? "full-access"}, the broadest mode allowed here, can use ${toolText(name)} for this, and then only after the user confirms it. This run is in ${modes.runtimeMode}/${modes.interactionMode}, so it was not done. Do not try another way to do it.`;
  }
};

/** A call that needs a card from a caller no card can be shown for: an MCP client with no thread. */
export const NO_CARD_TEXT =
  "This needs the user's confirmation in this access level, and this MCP client has no thread to show a confirm card in, so it was not done. Ask the user to do it themselves.";

/** An approval for someone else from a caller no card can be shown for (§7b). */
export const APPROVE_FOR_OTHERS_NO_THREAD_TEXT =
  "Approving for someone else needs the user to confirm it themselves, and this MCP client has no thread to show them a confirm card in, so it was not done. Ask the user to approve it themselves.";

/** Issuing a credential (a pairing, invite or guest link, a webhook URL) with no thread to ask in. */
export const ISSUE_IDENTITY_NO_THREAD_TEXT =
  "This creates a link or secret that lets someone reach this environment or account, which needs the user to confirm it themselves, and this MCP client has no thread to show them a confirm card in, so it was not done. Ask the user to create it themselves.";

/** A thread's call that needs a card where this server cannot show one. */
export const CANNOT_ASK_TEXT =
  "This needs the user's confirmation in this run's mode, and this run cannot ask for it, so it was not done. Ask the user to do it themselves.";

export const DENIED_TEXT =
  "The user did not approve this (they declined it, or did not answer within an hour), so it was not done. Do not try another way to do it.";
