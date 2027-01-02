import { assert, it } from "@effect/vitest";
import { type IssueUpdateInput, type PullRequestActionInput, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as IssueService from "../../issue/IssueService.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as PullRequestService from "../../pullRequest/PullRequestService.ts";
import { type JobDetail, newItem, withItem, withRun } from "./jobModel.ts";
import { newJob } from "./jobOperations.ts";
import * as JobOutside from "./JobOutside.ts";

const ISSUE = "https://github.com/shop/web/issues/3";
const PULL = "https://github.com/shop/web/pull/";

const job = (): JobDetail => {
  const started = withRun(newJob({ name: "a", result: "a", now: 0 }), {
    id: 1,
    role: "owner",
    step: null,
    attempt: 1,
    threadId: ThreadId.make("owner"),
    startKey: "run",
    status: "stopped",
    startedAt: 0,
    endedAt: 0,
    wroteCode: false,
    result: null,
    body: {},
  });
  const waiting = withItem(
    started,
    newItem(
      "wait",
      "issue",
      "cancelled",
      { on: "issue", url: ISSUE, text: "the issue", labels: { trigger: "agent:todo" } },
      0,
    ),
  );
  return [4, 5, 6].reduce(
    (detail, number) =>
      withItem(
        detail,
        newItem(
          "output",
          `pr:${number}`,
          "active",
          {
            type: "pr",
            url: `${PULL}${number}`,
            text: "a",
            state: number === 6 ? "merged" : "open",
          },
          0,
        ),
      ),
    waiting,
  );
};

it.effect(
  "a job's links are read, and dropping it takes off its trigger label and auto-merge",
  () =>
    Effect.gen(function* () {
      let issueState: "open" | "completed" = "open";
      const updates: Array<IssueUpdateInput> = [];
      const actions: Array<PullRequestActionInput> = [];
      const context = yield* Layer.build(
        JobOutside.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ProjectionStore.ProjectionStoreV2, {
                getThreadShell: () => Effect.succeed({ projectId: "project" }),
              } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
              Layer.succeed(IssueService.IssueService, {
                resolveUrl: () =>
                  Effect.succeed({
                    projectId: "project",
                    tracker: "github",
                    host: "github.com",
                    scope: "shop/web",
                    key: "3",
                    writable: true,
                  }),
                detail: () =>
                  Effect.succeed({
                    host: "github.com",
                    state: { category: issueState, name: issueState },
                    labels: [{ name: "agent:todo" }, { name: "bug" }],
                    linkedPullRequests: [
                      {
                        repository: "shop/web",
                        number: 9,
                        title: "Fix",
                        url: `${PULL}9`,
                        state: "open",
                        closesIssue: true,
                      },
                      {
                        repository: "shop/web",
                        number: 8,
                        title: "Cited",
                        url: `${PULL}8`,
                        state: "open",
                        closesIssue: false,
                      },
                    ],
                  }),
                update: (input: IssueUpdateInput) => Effect.sync(() => void updates.push(input)),
              } as unknown as IssueService.IssueService["Service"]),
              Layer.succeed(PullRequestService.PullRequestService, {
                summary: ({ number }: { readonly number: number }) =>
                  number === 5
                    ? Effect.fail("offline")
                    : Effect.succeed({
                        url: `${PULL}${number}`,
                        title: "a",
                        state: "open",
                        autoMergeEnabled: true,
                      }),
                runAction: (input: PullRequestActionInput) =>
                  Effect.sync(() => void actions.push(input)),
              } as unknown as PullRequestService.PullRequestService["Service"]),
            ),
          ),
        ),
      );
      const waiting = job();
      const { facts, failed: unread } = yield* Context.get(context, JobOutside.JobOutside).read({
        ...waiting,
        items: waiting.items.map((item) =>
          item.kind === "wait" ? { ...item, status: "waiting" as const } : item,
        ),
      });
      assert.isTrue(unread);
      assert.deepEqual(
        facts.map((fact) =>
          fact.type === "issue"
            ? [fact.labels, fact.pullRequests.map(({ key }) => key)]
            : fact.pullRequest.key,
        ),
        [[["agent:todo", "bug"], ["github.com/shop/web#9"]], "github.com/shop/web#4"],
      );
      const outside = Context.get(context, JobOutside.JobOutside);
      const { going, halted } = yield* outside.stop(job());
      assert.deepEqual(
        updates.map(({ key, labels }) => [key, labels]),
        [["3", ["bug"]]],
      );
      assert.deepEqual(
        actions.map(({ number, action }) => [number, action]),
        [[4, "disable-auto-merge"]],
      );
      assert.deepEqual(going, [`${PULL}5`]);
      assert.deepEqual(
        halted.map(({ label, url }) => label ?? url),
        ["agent:todo", `${PULL}4`],
      );
      // Taken up again, it comes back where it can; what is there already is left as it is.
      updates.length = 0;
      actions.length = 0;
      const lost = yield* outside.restore(job(), [
        { ...halted[0]!, label: "queued" },
        halted[1]!,
        { url: `${PULL}5` },
      ]);
      assert.deepEqual(updates.at(-1)?.labels, ["agent:todo", "bug", "queued"]);
      assert.isEmpty(actions);
      assert.deepEqual(lost, [`${PULL}5`]);
      // An issue closed meanwhile stays as it is, and that is nothing to report.
      updates.length = 0;
      issueState = "completed";
      assert.isEmpty(
        yield* outside.restore(job(), [halted[0]!, { ...halted[0]!, label: "queued" }]),
      );
      assert.isEmpty(updates);
    }),
);
