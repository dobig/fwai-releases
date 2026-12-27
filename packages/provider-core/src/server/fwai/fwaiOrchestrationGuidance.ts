/**
 * fwai: when fwai has the feature, agents use fwai's. Subagents go through `delegate_task` (native
 * ones only for quick read-only lookups), long work is delegated so the thread stays free, and
 * timed work uses `schedule_task`, not the provider's own scheduler. A credential comes from the
 * vault (`secret_list`) before a `request_secret` card. See docs/fwai/upstream.md.
 */

const UPSTREAM_NATIVE_SUBAGENT_LINE = "- Subagents: use your native tool";
const UPSTREAM_DELEGATE_ONLY_LINE = "- Use `delegate_task` for subagents";

export const FWAI_NATIVE_SUBAGENT_LINE = `- Subagents: Use \`delegate_task\`, even on your provider and model. A native subagent (Claude \`Agent\`, Codex \`spawn_agent\`) only for a quick read-only lookup, such as an \`Explore\` search, in the foreground (\`run_in_background:false\`; Codex: then wait). Workflow only when asked.`;

export const FWAI_DELEGATE_LONG_WORK_LINE = `- In a top-level thread, keep it free: work of more than a few minutes or many steps (a multi-file change, a long build or test fix loop, broad research, a review) goes to \`delegate_task\` with \`mode:"async"\` (\`isolation:"worktree"\` when it edits a repo), even if you would otherwise not spawn. The child sees none of this conversation: brief the goal, missing context, files, decisions made, constraints, and what done is and what to report. Tell the user in a line, end your turn, follow its \`next\`. A handful of tool calls stays here; a command you only wait on can run in your background shell.`;

export const FWAI_SCHEDULING_LINE = `- Timed or recurring work ("every 30 minutes", "tomorrow at 9", "report back automatically"): \`schedule_task\` (\`list_scheduled_tasks\`, \`delete_scheduled_task\`, \`run_scheduled_task_now\`), never your own scheduler (\`CronCreate\`, \`CronList\`, \`CronDelete\`, \`RemoteTrigger\`, \`/loop\`, \`/schedule\`). Waiting on your own background work is not scheduling.`;

// The plugin tool is deferred: without this line a bare "make me a plugin" became a browser
// extension or a mod of the agent's own harness.
export const FWAI_PLUGINS_LINE = `- A plugin the request ties to nothing else (the project's code or stack, a browser, an editor, your own harness) is a fwai plugin, a small app in fwai's sidebar: read \`fwai_plugins\` \`guide\` first. Without that tool, plugins are off: they turn on in Settings → Labs → Plugins.`;

const UPSTREAM_SECRET_SENTENCE =
  "- A login, token, PIN, pairing code or sudo password only the user can give: call `request_secret`, not a chat ask or a handoff.";

export const FWAI_SECRET_SENTENCE =
  "- A login, token, PIN, pairing code or sudo password: look in env and project files first. Not there: call `secret_list`; if an entry fits, pass its `name` to `request_secret`, else open a `request_secret` card. Never a chat ask or a handoff.";

const ORCHESTRATION_HEADING = "## T3 Code orchestration";
const VISUALS_HEADING = "### Visuals and preview";

// Clients show each ```options block as buttons, and send the picks as the user's next message.
export const FWAI_INLINE_OPTIONS_SECTION = `### Choices in your reply

Only in a top-level thread, replying to the user; never as a subagent, a delegated child or a group chat AI. When your reply ends with decisions only the user can make, ask each in your Markdown and put one fenced \`options\` block under it, which fwai shows as buttons. Don't ask them again with a question tool (\`AskUserQuestion\`, \`request_user_input\`); use one only when you must stop mid-task for the answer. Ask open questions in plain text.

\`\`\`options
id: 1
label: Storage
- Local (recommended)
- Cloud
\`\`\`

Number \`id\` from 1 in each reply; it only tells that reply's questions apart. The user never sees \`id\`, so never mention it in your text: name a question by what it asks. Ask again, with its \`options\` block, any question an earlier reply left unanswered that still needs a decision. \`label\` is a few words. Add \`multiple: true\` when several choices can apply. Mark the choice you advise \`(recommended)\`.`;

/** Rewrites upstream's orchestration sections with fwai's subagent, delegation, scheduling and vault rules. */
export const withFwaiOrchestrationGuidance = (upstream: string): string => {
  const section = upstream.replace(UPSTREAM_SECRET_SENTENCE, FWAI_SECRET_SENTENCE);
  if (section.startsWith(VISUALS_HEADING)) return `${section}\n\n${FWAI_INLINE_OPTIONS_SECTION}`;
  if (!section.startsWith(ORCHESTRATION_HEADING)) return section;
  const added = [FWAI_DELEGATE_LONG_WORK_LINE, FWAI_SCHEDULING_LINE, FWAI_PLUGINS_LINE];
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
