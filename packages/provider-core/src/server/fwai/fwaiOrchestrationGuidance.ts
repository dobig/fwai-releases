/**
 * fwai: when fwai has the feature, agents use fwai's. Subagents go through `delegate_task` (native
 * ones only for quick read-only lookups), long work is delegated so the thread stays free, and
 * timed work uses `schedule_task`, not the provider's own scheduler. See docs/fwai/upstream.md.
 */

const UPSTREAM_NATIVE_SUBAGENT_LINE = "- Subagents: use your native tool";
const UPSTREAM_DELEGATE_ONLY_LINE = "- Use `delegate_task` for subagents";

export const FWAI_NATIVE_SUBAGENT_LINE = `- Subagents: Use \`delegate_task\`, even on your provider and model. A native subagent (Claude \`Agent\`, Codex \`spawn_agent\`) only for a quick read-only lookup, such as an \`Explore\` search, in the foreground (\`run_in_background:false\`; Codex: then wait). Workflow only when asked.`;

export const FWAI_DELEGATE_LONG_WORK_LINE = `- In a top-level thread, keep it free: work of more than a few minutes or many steps (a multi-file change, a long build or test fix loop, broad research, a review) goes to \`delegate_task\` with \`mode:"async"\` (\`isolation:"worktree"\` when it edits a repo), even if you would otherwise not spawn. The child sees none of this conversation: brief the goal, missing context, files, decisions made, constraints, and what done is and what to report. Tell the user in a line, end your turn, follow its \`next\`. A handful of tool calls stays here; a command you only wait on can run in your background shell.`;

export const FWAI_SCHEDULING_LINE = `- Timed or recurring work ("every 30 minutes", "tomorrow at 9", "report back automatically"): \`schedule_task\` (\`list_scheduled_tasks\`, \`delete_scheduled_task\`, \`run_scheduled_task_now\`), never your own scheduler (\`CronCreate\`, \`CronList\`, \`CronDelete\`, \`RemoteTrigger\`, \`/loop\`, \`/schedule\`). Waiting on your own background work is not scheduling.`;

const ORCHESTRATION_HEADING = "## T3 Code orchestration";

/** Rewrites upstream's orchestration section with fwai's subagent, delegation and scheduling rules. */
export const withFwaiOrchestrationGuidance = (section: string): string => {
  if (!section.startsWith(ORCHESTRATION_HEADING)) return section;
  const added = [FWAI_DELEGATE_LONG_WORK_LINE, FWAI_SCHEDULING_LINE];
  const lines = section.split("\n");
  const at = lines.findIndex(
    (line) =>
      line.startsWith(UPSTREAM_NATIVE_SUBAGENT_LINE) ||
      line.startsWith(UPSTREAM_DELEGATE_ONLY_LINE),
  );
  if (at === -1) return [section, ...added].join("\n");
  const subagents = lines[at]!.startsWith(UPSTREAM_NATIVE_SUBAGENT_LINE)
    ? FWAI_NATIVE_SUBAGENT_LINE
    : lines[at]!;
  return [...lines.slice(0, at), subagents, ...added, ...lines.slice(at + 1)].join("\n");
};
