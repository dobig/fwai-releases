// fwai: a conversation in fwai Bot's window with everything the system can put between the words, so
// the web and phone apps are tested on the same history.
import type { OrchestrationV2ProjectedTurnItem, OrchestrationV2TurnItem } from "@t3tools/contracts";

import { botTaskScenarioBuilder } from "./botTaskResultsScenarios.ts";

type Item = OrchestrationV2TurnItem;

/** Fields a rule reads, on the base of a reply: the rest of an item is of no matter here. */
export function botWindowScenario(threadId?: Parameters<typeof botTaskScenarioBuilder>[0]) {
  let second = 0;
  const rows: OrchestrationV2ProjectedTurnItem[] = [];
  const add = (runId: string, id: string, type: Item["type"], fields: object = {}) => {
    second += 1;
    const [row] = botTaskScenarioBuilder(threadId).prompt(id, { runId, second }, "").projected();
    const {
      messageId: _,
      createdBy: __,
      creationSource: ___,
      ...rest
    } = row!.item as Extract<Item, { type: "user_message" }>;
    const { inputIntent: ____, text: _____, attachments: ______, ...base } = rest;
    rows.push({
      ...row!,
      position: rows.length,
      item: { ...base, ordinal: rows.length, type, ...fields } as Item,
    });
  };
  const says = (runId: string, id: string, text: string, fields: object = {}) =>
    add(runId, id, "assistant_message", { messageId: id, text, streaming: false, ...fields });
  const user = (runId: string, id: string, text: string, fields: object = {}) =>
    add(runId, id, "user_message", {
      messageId: id,
      text,
      createdBy: "user",
      creationSource: "web",
      inputIntent: "turn_start",
      attachments: [],
      ...fields,
    });
  return { rows, add, says, user };
}

/** Work handed out, a question answered, a result, a schedule that speaks, and one failure. */
export function wholeConversation(threadId?: Parameters<typeof botWindowScenario>[0]) {
  const { add, rows, says, user } = botWindowScenario(threadId);
  const subagent = {
    subagentId: "checkout",
    origin: "app_owned",
    driver: "claudeAgent",
    providerInstanceId: "claudeAgent",
    childThreadId: "owner",
    prompt: "make checkout fast",
    result: "J1 done, PR #12",
  };
  user("ask", "ask", "结账太慢了，修一下", {
    modelSwitch: { from: {}, to: {} },
    freshContext: true,
  });
  add("ask", "thought", "reasoning", { text: "Hm.", streaming: false });
  says("ask", "looking", "我先看一眼。");
  add("ask", "read", "command_execution", { input: "cat MEMORY.md", output: "", exitCode: 1 });
  add("ask", "plan", "todo_list", { planId: "p", steps: [] });
  add("ask", "delegate", "dynamic_tool", { toolName: "mcp__fwai-code__delegate_task", input: {} });
  add("ask", "owner", "subagent", subagent);
  says("ask", "started", "已经开始修了，好了告诉你。");
  user("ask", "steer", "顺便看看退款", { inputIntent: "steer" });
  says("ask", "added", "好，退款也一起看。");
  add("ask", "files", "checkpoint", { checkpointId: "c", scopeId: "s", files: [] });
  // The owner's question was answered on its card.
  add("asked", "note", "notification", {
    source: { kind: "delegated_task", taskIds: ["checkout"] },
    outcome: "completed",
    summary: 'Delegated task "checkout" has a question',
  });
  add("asked", "question", "user_input_request", { requestId: "q", questions: [] });
  add("asked", "approval", "approval_request", { requestId: "a", requestKind: "command" });
  add("asked", "secret", "secret_request", { label: "Key", reason: "", secretStatus: "saved" });
  // It is done, and the Bot tells it.
  add("done", "wake", "notification", {
    source: { kind: "delegated_task", taskIds: ["checkout"] },
    outcome: "completed",
    summary: 'Delegated task "checkout" finished',
  });
  add("done", "compacted", "compaction", { driver: null });
  says("done", "result", "结账现在 1 秒内打开。");
  // A schedule speaks, and another has nothing to say after a step of it failed.
  user("morning", "morning", "Look at the news.", { scheduledTaskId: "morning" });
  add("morning", "news", "web_search", {});
  says("morning", "news-said", "早，今天有两件事。");
  user("silent", "silent", "Look at CI.", { scheduledTaskId: "ci" });
  add("silent", "ci", "command_execution", { input: "gh run list", status: "failed" });
  says("silent", "nothing", " ");
  // A turn that failed.
  user("fails", "again", "再看看首页");
  add("fails", "retrying", "system_notice", { message: "Retrying", level: "warning" });
  add("fails", "error", "error", {
    status: "failed",
    failure: { class: "transport_error", message: "API Error: 529 overloaded_error" },
  });
  add("fails", "switched", "handoff", { fromProviderInstanceIds: [], toModel: "x" });
  return rows;
}

/** What of it was said, all in view while the Bot works. */
export const WHOLE_CONVERSATION = [
  "ask",
  "looking",
  "started",
  "steer",
  "added",
  "result",
  "news-said",
  "again",
];

/** What of it was said on the way, which its turn folds once it is over. */
const ON_THE_WAY: ReadonlySet<string> = new Set(["looking", "started"]);
export const FOLDED_CONVERSATION = WHOLE_CONVERSATION.filter((id) => !ON_THE_WAY.has(id));
