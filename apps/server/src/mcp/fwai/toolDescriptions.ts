// fwai: fwai's additions to upstream tool descriptions, appended where tools are registered
// (toolRegistration.ts) and where the mcp-tool-use eval reads them.

const FWAI_TOOL_DESCRIPTION_SUFFIXES: Readonly<Record<string, string>> = {
  t3_environment_preferences_update: " Any other setting: `fwai_settings_update`.",
  schedule_task:
    " Use it for any timed or recurring request, not your own cron, loop or remote-trigger tools. In a group chat the whole group sees a webhook URL, and anyone with it can run the task: never put a secret there.",
  pull_request_update:
    " `action` deletes or updates its branch, turns auto-merge off, reverts it, or approves waiting workflow runs.",
  pull_request_respond:
    " editCommentId rewrites one of your comments with body. reaction adds or removes an emoji reaction on the PR or a comment; pull_request_read shows comment ids and reactions.",
  pull_request_review:
    " Without verdict, returns the files marked viewed on the host, after marking or unmarking those in viewedFiles.",
  comment_on_issue:
    " reaction adds or removes an emoji reaction on the issue or a comment, with or without body; read_issue shows reactions.",
};

/** A tool's description as agents see it (#scheduling: fwai's scheduler over the provider's). */
export const withFwaiToolDescription = (tool: { name: string; description?: string | undefined }) =>
  `${tool.description ?? ""}${FWAI_TOOL_DESCRIPTION_SUFFIXES[tool.name] ?? ""}`;
