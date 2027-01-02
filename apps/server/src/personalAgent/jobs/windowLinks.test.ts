import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  IssueTrackerKind,
  type OrchestrationV2ServerCommand,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";

import { jobsGoLive } from "./jobsLive.ts";
import { WINDOW } from "./jobWorld.testkit.ts";
import { linkToolRefused, windowLinkVerdict, withoutWindowThreads } from "./windowLinks.ts";

const TASK = ThreadId.make("thread:task");
const pull = { host: "github.com", repository: "shop/web", number: 7 };
const commandId = CommandId.make("command");
const link = (threadId: ThreadId, source: "manual" | "created" | "agent" | "stack") =>
  ({
    type: "thread.pull-request.link",
    commandId,
    threadId,
    ...pull,
    url: "https://github.com/shop/web/pull/7",
    source,
  }) satisfies OrchestrationV2ServerCommand;
const issue = (threadId: ThreadId) =>
  ({
    type: "thread.issue.link",
    commandId,
    threadId,
    tracker: IssueTrackerKind.make("github"),
    host: "github.com",
    scope: "shop/web",
    key: "3",
    projectId: ProjectId.make("project"),
    url: "https://github.com/shop/web/issues/3",
    displayKey: "#3",
    title: "Slow",
    source: "agent",
  }) satisfies OrchestrationV2ServerCommand;

describe("links of the Bot's window", () => {
  it("that somebody asks for are refused, and ones the server makes itself change nothing", () => {
    const off = jobsGoLive();
    for (const command of [link(WINDOW, "agent"), link(WINDOW, "manual"), issue(WINDOW)]) {
      assert.deepEqual(windowLinkVerdict(command), { type: "refuse" });
    }
    const watch = {
      type: "thread.pull-request.watch",
      commandId,
      threadId: WINDOW,
      ...pull,
    } as const;
    assert.equal(windowLinkVerdict({ ...watch, watching: true }).type, "refuse");
    assert.equal(windowLinkVerdict({ ...watch, watching: false }).type, "send");
    for (const source of ["created", "stack"] as const) {
      const verdict = windowLinkVerdict(link(WINDOW, source));
      assert.equal(
        verdict.type === "send" ? verdict.command.type : verdict.type,
        "thread.pull-request.unlink",
      );
    }
    const update = {
      type: "thread.metadata.update",
      commandId,
      threadId: WINDOW,
      title: "fwai Bot",
      branch: "main",
      linkedPullRequest: { projectId: ProjectId.make("p"), repository: "shop/web", number: 7 },
    } as unknown as OrchestrationV2ServerCommand;
    assert.deepEqual(windowLinkVerdict(update), {
      type: "send",
      command: { type: "thread.metadata.update", commandId, threadId: WINDOW, title: "fwai Bot" },
    } as never);
    // A search for the branch's pull request that was under way finds nothing for it.
    const found = {
      type: "thread.pull-request.sync",
      commandId,
      threadId: WINDOW,
      branchPullRequest: { projectId: ProjectId.make("p"), repository: "shop/web", number: 7 },
    } as unknown as OrchestrationV2ServerCommand;
    const verdict = windowLinkVerdict(found);
    assert.deepInclude(verdict.type === "send" ? verdict.command : {}, { branchPullRequest: null });
    for (const tool of [
      "link_issue",
      "link_pull_request",
      "link_pull_requests",
      "watch_pull_request",
    ]) {
      assert.isTrue(linkToolRefused(tool, {}, WINDOW), tool);
      assert.isTrue(linkToolRefused(tool, { threadId: WINDOW }, TASK), tool);
      assert.isFalse(linkToolRefused(tool, { threadId: TASK }, WINDOW), tool);
    }
    assert.isFalse(linkToolRefused("unlink_pull_request", {}, WINDOW));
    // The server never looks for a pull request of the window's branch.
    const snapshot = { snapshotSequence: 1, threads: [{ id: WINDOW }, { id: TASK }] };
    assert.deepEqual(withoutWindowThreads(snapshot).threads, [{ id: TASK }]);
    off();
  });

  it("of other threads, and of the window without jobs, go through as they are", () => {
    const off = jobsGoLive();
    for (const command of [link(TASK, "agent"), link(TASK, "created"), issue(TASK)]) {
      assert.deepEqual(windowLinkVerdict(command), { type: "send", command });
    }
    off();
    assert.equal(windowLinkVerdict(link(WINDOW, "agent")).type, "send");
    assert.isFalse(linkToolRefused("link_issue", {}, WINDOW));
  });
});
