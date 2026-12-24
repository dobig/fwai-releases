// fwai: what a group chat bot can never be granted (the permissions design §3, §3a: ⛔, §7a.3).
// A tool every way of calling needs one of those for is hidden from group chat runs; a call of
// any other tool that needs one is refused before its arguments are checked.
import { fwaiPermissionSpec, type FwaiPermissionId } from "@t3tools/contracts";

import {
  requiredPermissions,
  TOOL_PERMISSIONS,
  type Requirement,
  type ToolCondition,
  type ToolPermissionRule,
} from "./toolPermissions.ts";

const neverForBots = (id: FwaiPermissionId) => fwaiPermissionSpec(id).bot === "never";

/**
 * The least each way of calling the tool needs: per read-only form, action and branch value.
 * Arguments and conditions only ever add to it, so they are left out.
 */
const leastRequirements = (rule: ToolPermissionRule): ReadonlyArray<Requirement> => {
  const bases =
    rule.readsWithout === undefined ? [rule.requires] : [rule.requires, rule.readsWithout.requires];
  const actions =
    rule.actions === undefined
      ? [[]]
      : [
          ...Object.values(rule.actions).map((action) => action.requires),
          ...(rule.noAction === undefined ? [] : [rule.noAction.requires]),
        ];
  const branches =
    rule.branch === undefined ? [[]] : Object.values(rule.branch.values).map((v) => v.requires);
  return bases.flatMap((base) =>
    actions.flatMap((action) => branches.map((branch) => [...base, ...action, ...branch])),
  );
};

/** Internal names of the tools a group chat run is never offered: every call needs a ⛔ permission. */
export const BOT_HIDDEN_TOOLS: ReadonlySet<string> = new Set(
  Object.entries(TOOL_PERMISSIONS)
    .filter(([, rule]) => {
      if (rule.outsideIam === true) return false;
      const ways = leastRequirements(rule);
      return ways.length > 0 && ways.every((way) => way.some(neverForBots));
    })
    .map(([name]) => name),
);

/**
 * The first ⛔ permission this call needs, given the facts the gate knows; `undefined` when it
 * needs none or the table does not cover it.
 */
export const botNeverPermission = (
  name: string,
  args: Readonly<Record<string, unknown>>,
  facts?: ReadonlySet<ToolCondition>,
): FwaiPermissionId | undefined => {
  const needed = requiredPermissions(name, args, facts);
  return needed === undefined ? undefined : [...needed].find(neverForBots);
};

export const botNeverRefusal = (permission: FwaiPermissionId) =>
  `A group chat bot cannot do this: it needs ${permission} (${fwaiPermissionSpec(permission).description.replace(/\.$/u, "")}), which no bot can be granted or ask for. Do not retry or try another way; tell whoever asked that the bot's owner has to do it themselves.`;
