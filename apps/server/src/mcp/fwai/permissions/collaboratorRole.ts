// fwai: the collaborator role (the permissions design §12): today's behaviour minus its holes. No
// environment configuration, projects, §3a, sensitive reads, approvals for others, ⛔, browser,
// devices, secrets, forge writes or schedules (a task outlives the share and its mode ceiling).
// A share's "require approval" only caps the run's mode and never widens this.
import type { FwaiPermissionId } from "@t3tools/contracts";

import { requiredPermissions, toolPermissionRule, type ToolCondition } from "./toolPermissions.ts";

export const COLLABORATOR_PERMISSIONS: ReadonlySet<FwaiPermissionId> = new Set<FwaiPermissionId>([
  // A, B: basics and output
  "fwai.tools.discover",
  "fwai.output.reply",
  "fwai.output.render",
  "fwai.attachments.send",
  // D: subagents
  "fwai.tasks.create",
  "fwai.tasks.get",
  "fwai.tasks.cancel",
  // E: threads, cut to its own subtree and threads shared with it by the gate; never escalate
  "fwai.threads.read",
  "fwai.threads.message",
  "fwai.threads.answer",
  "fwai.threads.stop",
  "fwai.threads.update",
  "fwai.threads.configure",
  // G: its own worktrees and their handoff only
  "fwai.worktrees.read",
  "fwai.worktrees.handoff",
  // J: forge reads only
  "fwai.pulls.read",
  "fwai.issues.read",
  // O: native capabilities, held under the run's mode
  "fwai.workspace.read",
  "fwai.workspace.write",
  "fwai.shell.exec",
]);

/**
 * Whether a collaborator's run may make this call: the table covers it, the tool is not one
 * today's gate refuses by name, and the role holds everything it needs.
 */
export const collaboratorMayCall = (
  name: string,
  args: Readonly<Record<string, unknown>>,
  facts?: ReadonlySet<ToolCondition>,
): boolean => {
  // Some refused tools need only permissions the role holds (t3_thread_organize, fwai_issue_update,
  // the read actions of fwai_thread_shares and fwai_thread_rollback, …). Dropping `legacy` first
  // needs those split into their own permissions.
  if (toolPermissionRule(name)?.legacy?.collaborator === "refused") return false;
  const needed = requiredPermissions(name, args, facts);
  return needed !== undefined && [...needed].every((id) => COLLABORATOR_PERMISSIONS.has(id));
};
