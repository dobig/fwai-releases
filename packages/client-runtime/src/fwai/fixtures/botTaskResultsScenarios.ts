// fwai: Bot window turns whose tasks finish one at a time, as projected turn items, so the
// web and mobile timelines are tested on the same history.
import {
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

const BOT_WINDOW_THREAD_ID = ThreadId.make("personal-agent-00000000-0000-4000-8000-000000000987");
export const PLAIN_THREAD_ID = ThreadId.make("thread-plain-987");

const CI_RESULT = [
  "### CI on `main`",
  "",
  "The failing job is `web-tests`. `MessagesTimeline.logic.test.ts` times out after 30 s because",
  "the fixture opens a real socket. Nothing else failed:",
  "",
  "- `server-tests`, `mobile-tests` and `typecheck` pass.",
  "- The flaky test started with yesterday's merge of the socket retry change.",
  "- Re-running the job gives the same timeout, so it is not a runner problem.",
  "",
  "I would mock the socket in that one fixture; the fix is three lines and I can open a PR.",
].join("\n");

const REVIEW_RESULT = [
  "### Review of PR #12",
  "",
  "The change is ready to merge after one fix. The new retry loop never gives up when the",
  "relay answers 401, so a signed-out client keeps reconnecting every two seconds.",
  "",
  "1. Stop retrying on 401 and 403 and surface the sign-in prompt.",
  "2. The rest (backoff, jitter, the new test) looks right.",
  "",
  "I left the comment on the PR.",
].join("\n");

export const SHORT_CI_RESULT = "CI is green again: the flaky test passed on retry.";
export const SHORT_REVIEW_RESULT = "PR #12 is approved; no changes needed.";

type ScenarioOptions = {
  readonly threadId?: ThreadId | undefined;
  readonly firstResult?: string | undefined;
  readonly secondResult?: string | undefined;
};

type ItemInput = { readonly runId: string; readonly second: number };

export function botTaskScenarioBuilder(threadId: ThreadId = BOT_WINDOW_THREAD_ID) {
  const items: OrchestrationV2TurnItem[] = [];
  const at = (second: number) =>
    DateTime.makeUnsafe(Date.UTC(2026, 11, 28, 9, 0, 0) + second * 1000);
  const base = (id: string, { runId, second }: ItemInput) => ({
    id: TurnItemId.make(id),
    threadId,
    runId: RunId.make(runId),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: items.length,
    status: "completed" as const,
    title: null,
    startedAt: at(second),
    completedAt: at(second),
    updatedAt: at(second),
  });
  const push = (item: OrchestrationV2TurnItem) => {
    items.push(item);
    return builder;
  };
  const builder = {
    prompt: (id: string, input: ItemInput, text: string) =>
      push({
        ...base(id, input),
        type: "user_message",
        messageId: MessageId.make(id),
        createdBy: "user",
        creationSource: "web",
        inputIntent: "turn_start",
        text,
        attachments: [],
      }),
    steer: (id: string, input: ItemInput, text: string) =>
      push({
        ...base(id, input),
        type: "user_message",
        messageId: MessageId.make(id),
        createdBy: "user",
        creationSource: "web",
        inputIntent: "steer",
        text,
        attachments: [],
      }),
    task: (taskId: string, input: ItemInput, id = `task-${taskId}`) =>
      push({
        ...base(id, input),
        type: "subagent",
        subagentId: NodeId.make(taskId),
        origin: "app_owned",
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        childThreadId: ThreadId.make(`thread-task-${taskId}`),
        prompt: taskId,
        result: null,
      }),
    taskDone: (id: string, taskIds: ReadonlyArray<string>, input: ItemInput) =>
      push({
        ...base(id, input),
        type: "notification",
        source: { kind: "delegated_task", taskIds: taskIds.map((task) => NodeId.make(task)) },
        outcome: "completed",
        summary: "Task finished",
      }),
    reasoning: (id: string, input: ItemInput) =>
      push({
        ...base(id, input),
        type: "reasoning",
        text: "Reading the task result.",
        streaming: false,
      }),
    command: (id: string, input: ItemInput) =>
      push({
        ...base(id, input),
        type: "command_execution",
        input: "gh run view --log-failed",
        output: "ok",
        exitCode: 0,
      }),
    reply: (id: string, input: ItemInput, text: string, phase?: "commentary" | "final_answer") =>
      push({
        ...base(id, input),
        type: "assistant_message",
        messageId: MessageId.make(id),
        text,
        streaming: false,
        ...(phase === undefined ? {} : { phase }),
      }),
    projected: (): OrchestrationV2ProjectedTurnItem[] =>
      items.map((item, position) => ({
        position,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: item.id,
        item,
      })),
    latestRun: () => {
      const last = items.at(-1)!;
      const runId = last.runId!;
      const first = items.find((item) => item.runId === runId)!;
      return {
        runId,
        status: "completed" as const,
        startedAt: DateTime.formatIso(first.startedAt!),
        completedAt: DateTime.formatIso(last.completedAt!),
      };
    },
  };
  return builder;
}

/** One message starts two tasks; each result arrives in its own wake. */
export function twoTasksOneMessage(options?: ScenarioOptions) {
  return botTaskScenarioBuilder(options?.threadId)
    .prompt("ask", { runId: "launch", second: 0 }, "Check why CI fails and review PR #12.")
    .task("ci", { runId: "launch", second: 2 })
    .task("review", { runId: "launch", second: 3 })
    .reply("started", { runId: "launch", second: 4 }, "I started two tasks: CI and the review.")
    .taskDone("ci-done", ["ci"], { runId: "wake-ci", second: 60 })
    .reasoning("ci-thinking", { runId: "wake-ci", second: 61 })
    .reply("ci-result", { runId: "wake-ci", second: 62 }, options?.firstResult ?? CI_RESULT)
    .taskDone("review-done", ["review"], { runId: "wake-review", second: 120 })
    .reply(
      "review-result",
      { runId: "wake-review", second: 122 },
      options?.secondResult ?? REVIEW_RESULT,
    );
}

function twoAsks(options: ScenarioOptions | undefined) {
  return botTaskScenarioBuilder(options?.threadId)
    .prompt("ask-ci", { runId: "launch-ci", second: 0 }, "Find out why CI fails.")
    .task("ci", { runId: "launch-ci", second: 2 })
    .reply("started-ci", { runId: "launch-ci", second: 3 }, "I started a task to look at CI.")
    .prompt("ask-review", { runId: "launch-review", second: 10 }, "Also review PR #12.")
    .task("review", { runId: "launch-review", second: 12 })
    .reply("started-review", { runId: "launch-review", second: 13 }, "Started the review too.");
}

/** Two messages start a task each; the second finishes while the Bot reports the first. */
export function secondTaskJoinsFirstWake(options?: ScenarioOptions) {
  return twoAsks(options)
    .taskDone("ci-done", ["ci"], { runId: "wake-ci", second: 60 })
    .reply("ci-result", { runId: "wake-ci", second: 62 }, options?.firstResult ?? CI_RESULT)
    .taskDone("review-done", ["review"], { runId: "wake-ci", second: 63 })
    .reply(
      "review-result",
      { runId: "wake-ci", second: 65 },
      options?.secondResult ?? REVIEW_RESULT,
    );
}

/** Two messages start a task each, and each result arrives in its own wake. */
export function twoMessagesTwoWakes(options?: ScenarioOptions) {
  return twoAsks(options)
    .taskDone("ci-done", ["ci"], { runId: "wake-ci", second: 60 })
    .reply("ci-result", { runId: "wake-ci", second: 62 }, options?.firstResult ?? CI_RESULT)
    .taskDone("review-done", ["review"], { runId: "wake-review", second: 120 })
    .reply(
      "review-result",
      { runId: "wake-review", second: 122 },
      options?.secondResult ?? REVIEW_RESULT,
    );
}

/** A wake reports the result, runs more tools, then signs off in a line. */
export function resultThenToolsThenSignOff(options?: Pick<ScenarioOptions, "threadId">) {
  return botTaskScenarioBuilder(options?.threadId)
    .prompt("ask", { runId: "launch", second: 0 }, "Find out why CI fails and fix it.")
    .task("ci", { runId: "launch", second: 2 })
    .reply("started", { runId: "launch", second: 3 }, "I started a task to look at CI.")
    .taskDone("ci-done", ["ci"], { runId: "wake-ci", second: 60 })
    .reply(
      "narration",
      { runId: "wake-ci", second: 61 },
      "Let me check the failing job's log first.",
    )
    .command("read-log", { runId: "wake-ci", second: 62 })
    .reply("ci-result", { runId: "wake-ci", second: 64 }, CI_RESULT)
    .command("open-pr", { runId: "wake-ci", second: 66 })
    .reply("sign-off", { runId: "wake-ci", second: 68 }, "Opened PR #13 with the fix.");
}

/** The second task's wake was queued while the first was reported, and its notice lands first. */
export function secondWakeQueuedEarly(options?: ScenarioOptions) {
  return botTaskScenarioBuilder(options?.threadId)
    .prompt("ask", { runId: "launch", second: 0 }, "Check why CI fails and review PR #12.")
    .task("ci", { runId: "launch", second: 2 })
    .task("review", { runId: "launch", second: 3 })
    .reply("started", { runId: "launch", second: 4 }, "I started two tasks: CI and the review.")
    .taskDone("ci-done", ["ci"], { runId: "wake-ci", second: 60 })
    .taskDone("review-done", ["review"], { runId: "wake-review", second: 61 })
    .reply("ci-result", { runId: "wake-ci", second: 62 }, options?.firstResult ?? CI_RESULT)
    .reply(
      "review-result",
      { runId: "wake-review", second: 70 },
      options?.secondResult ?? REVIEW_RESULT,
    );
}

/** As `secondTaskJoinsFirstWake`, with the first task's own row landing after its result. */
export function taskRowAfterResult(options?: ScenarioOptions) {
  return botTaskScenarioBuilder(options?.threadId)
    .prompt("ask-ci", { runId: "launch-ci", second: 0 }, "Find out why CI fails.")
    .task("ci", { runId: "launch-ci", second: 2 })
    .reply("started-ci", { runId: "launch-ci", second: 3 }, "I started a task to look at CI.")
    .prompt("ask-review", { runId: "launch-review", second: 10 }, "Also review PR #12.")
    .task("review", { runId: "launch-review", second: 12 })
    .reply("started-review", { runId: "launch-review", second: 13 }, "Started the review too.")
    .taskDone("ci-done", ["ci"], { runId: "wake-ci", second: 60 })
    .reply("ci-result", { runId: "wake-ci", second: 62 }, options?.firstResult ?? CI_RESULT)
    .task("ci", { runId: "launch-ci", second: 62 }, "task-ci-update")
    .taskDone("review-done", ["review"], { runId: "wake-ci", second: 63 })
    .reply(
      "review-result",
      { runId: "wake-ci", second: 65 },
      options?.secondResult ?? REVIEW_RESULT,
    );
}

/** The user steers the wake before the next task's notice joins it. */
export function steerBeforeNextNotice(options?: ScenarioOptions) {
  return botTaskScenarioBuilder(options?.threadId)
    .prompt("ask", { runId: "launch", second: 0 }, "Check why CI fails and review PR #12.")
    .task("ci", { runId: "launch", second: 2 })
    .task("review", { runId: "launch", second: 3 })
    .reply("started", { runId: "launch", second: 4 }, "I started two tasks: CI and the review.")
    .taskDone("ci-done", ["ci"], { runId: "wake-ci", second: 60 })
    .reply("ci-result", { runId: "wake-ci", second: 62 }, options?.firstResult ?? CI_RESULT)
    .steer("steer", { runId: "wake-ci", second: 63 }, "Also check the flaky test.")
    .taskDone("review-done", ["review"], { runId: "wake-ci", second: 64 })
    .reply(
      "review-result",
      { runId: "wake-ci", second: 66 },
      options?.secondResult ?? REVIEW_RESULT,
    );
}
