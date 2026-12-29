// fwai: what a group run's call is told when its bot lacks a permission (the permissions design
// §7 step 1, §7a.5): which one, what it is for, and whether the bot may ask its owner for it.
// The call is never held waiting; asking is `fwai_permission_request`, and the request ends.
import {
  FWAI_PERMISSIONS,
  type FwaiPermissionDenied,
  type FwaiPermissionId,
} from "@t3tools/contracts";
import { agentFacingMcpText, agentMcpToolName } from "@t3tools/shared/fwaiMcpNames";
import { McpSchema } from "effect/ai";

const REQUESTABLE_HINT =
  "You can ask your owner for it: call fwai_permission_request once with this permission and any others this request needs (fwai_tool_permissions shows what the tools you will use need), tell the group in one line that you asked your owner, and end this request. Do not retry this call, and never tell anyone to approve it in another thread.";
const SUBAGENT_HINT =
  "A delegated task cannot ask for permissions: stop, and report this refusal with its permission to the run that delegated you; that run asks your owner.";
const NOT_REQUESTABLE_HINT =
  "It cannot be asked for here: say in one line that you are not allowed to do that here. Do not retry this call or try another way around it.";

const snoozedHint = (snoozed: SnoozedAmong) =>
  `Your owner declined ${snoozed.permissions.join(", ")} until ${snoozed.until.slice(0, 10)}, so it cannot be asked for before then: say in one line that your owner declined it, and end this request. Do not retry this call or try another way around it.`;

export interface SnoozedAmong {
  readonly permissions: ReadonlyArray<FwaiPermissionId>;
  /** The latest of their snoozes: what is missing cannot all be held before then. */
  readonly until: string;
}

/**
 * The snoozed ones among what a call lacks. A call needs all of them, so any one snoozed means it
 * cannot succeed before the latest snooze ends, and asking is pointless until then.
 */
export const snoozedAmong = (
  missing: ReadonlyArray<FwaiPermissionId>,
  snoozed: ReadonlyMap<FwaiPermissionId, string> | undefined,
): SnoozedAmong | undefined => {
  const permissions = missing.filter((id) => snoozed?.has(id) === true);
  if (permissions.length === 0) return undefined;
  const until = permissions
    .map((id) => snoozed!.get(id)!)
    .reduce((latest, at) => (Date.parse(at) > Date.parse(latest) ? at : latest));
  return { permissions, until };
};

export interface DenialFacts {
  /**
   * 开发 and 所有 may ask, never 普通, a scheduled or webhook request, or a run in the bot's own
   * thread (an approval would have no side chat to continue in): the gate's `runRequestable`.
   */
  readonly requestable: boolean;
  readonly subagent: boolean;
  /** What its owner denied for a while, each until when. */
  readonly snoozed?: ReadonlyMap<FwaiPermissionId, string> | undefined;
}

export const permissionDenied = (
  tool: string,
  args: Readonly<Record<string, unknown>>,
  missing: ReadonlyArray<FwaiPermissionId>,
  facts: DenialFacts,
): FwaiPermissionDenied => {
  const [permission] = missing;
  const snoozed = snoozedAmong(missing, facts.snoozed);
  const requestable = facts.requestable && snoozed === undefined;
  const action = typeof args.action === "string" ? ` ${args.action}` : "";
  return {
    code: "permission_denied",
    permission: permission!,
    permissions: missing,
    description: missing.map((id) => `${id}: ${FWAI_PERMISSIONS[id].description}`).join(" "),
    resource: `${agentMcpToolName(tool)}${action}`,
    requestable,
    hint:
      facts.requestable && snoozed !== undefined
        ? snoozedHint(snoozed)
        : !requestable
          ? NOT_REQUESTABLE_HINT
          : facts.subagent
            ? SUBAGENT_HINT
            : REQUESTABLE_HINT,
  };
};

export const permissionDeniedResult = (denied: FwaiPermissionDenied) => {
  const shown = { ...denied, hint: agentFacingMcpText(denied.hint) };
  return new McpSchema.CallToolResult({
    isError: true,
    structuredContent: shown,
    content: [
      {
        type: "text",
        text: `permission_denied: this AI lacks ${denied.permissions.join(", ")} (${denied.description}) ${shown.hint}\n${JSON.stringify(shown)}`,
      },
    ],
  });
};
