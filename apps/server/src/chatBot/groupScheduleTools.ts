// fwai: the tools a group chat run uses for the group's scheduled tasks. In such a run they need no
// approval from the bot's owner: ChatBotSchedules limits them to the bot's own group tasks, and
// the relay runs none until a group owner or admin confirms it.

export const GROUP_SCHEDULE_TOOLS: ReadonlySet<string> = new Set([
  "schedule_task",
  "list_scheduled_tasks",
  "delete_scheduled_task",
]);
