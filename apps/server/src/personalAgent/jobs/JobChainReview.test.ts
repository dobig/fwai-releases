import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import type { PullRequestFacts } from "./jobFacts.ts";
import { itemsOf } from "./jobModel.ts";
import { makeJobWorld, WINDOW } from "./jobWorld.testkit.ts";

const refusalOf = <A, E extends { readonly message: string }>(effect: Effect.Effect<A, E>) =>
  Effect.flip(effect).pipe(Effect.map((error) => error.message));
const ISSUE = "https://github.com/shop/web/issues/31";
const pull = (number: number, state: PullRequestFacts["state"]): PullRequestFacts => ({
  key: `github.com/shop/web#${number}`,
  url: `https://github.com/shop/web/pull/${number}`,
  title: `PR ${number}`,
  state,
  checks: "passing",
  mergedAt: null,
});

describe("jobs on a chain", () => {
  it.effect("keep their own records, and the user's separation holds against every detour", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      yield* world.says("三件事");
      for (const name of ["a", "b", "c", "d"]) {
        yield* world.delegate(WINDOW, name, { name, result: name, conditions: [`${name} done`] });
      }
      const records = () => Effect.forEach(["J1", "J2", "J3"], (id) => world.job(id));
      const before = yield* records();
      yield* world.apply([
        { op: "chain", job: "J2", to: "J3" },
        { op: "chain", job: "J1", to: "J2" },
      ]);
      yield* world.apply([{ op: "wait", job: "J3", to: "J2" }]);
      assert.deepEqual(
        (yield* records()).map(({ job }) => job.chainId),
        [1, 1, 1],
      );
      assert.include(yield* world.jobs().read(["J2"]), "J1 a (running) → J2 b (running) → J3 c");

      yield* world.says("b 和它们不是一回事，拿出来");
      yield* world.apply([{ op: "unchain", job: "J2", quote: "拿出来" }]);
      const after = yield* records();
      assert.deepEqual(
        after.map(({ job }) => job.chainId),
        [1, null, 1],
      );
      for (const [index, detail] of after.entries()) {
        assert.deepEqual(itemsOf(detail, "condition"), itemsOf(before[index]!, "condition"));
        assert.deepEqual(detail.runs, before[index]!.runs);
        assert.equal(detail.job.lastActiveAt, before[index]!.job.lastActiveAt);
      }
      // It waited only because of the chain.
      assert.equal(itemsOf(after[2]!, "wait")[0]?.status, "cancelled");

      yield* world.says("继续");
      assert.include(
        yield* refusalOf(world.apply([{ op: "chain", job: "J2", to: "J1" }])),
        "took J2 off",
      );
      yield* world.apply([{ op: "chain", job: "J2", to: "J4" }]);
      assert.include(
        yield* refusalOf(world.apply([{ op: "chain", job: "J4", to: "J3" }])),
        "took J2 off",
      );
      yield* world.says("还是接回去吧");
      yield* world.apply([{ op: "chain", job: "J2", to: "J1", quote: "还是接回去吧" }]);
      assert.equal((yield* world.job("J4")).job.chainId, 1);
      // Two left, one taken off: no chain any more.
      yield* world.apply([
        { op: "unchain", job: "J1" },
        { op: "unchain", job: "J2" },
        { op: "unchain", job: "J3" },
      ]);
      assert.isNull((yield* world.job("J4")).job.chainId);
    }),
  );

  it.effect("refuse two that would wait for each other", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      yield* world.delegate(WINDOW, "a", { name: "a", result: "a" });
      yield* world.delegate(WINDOW, "b", { name: "b", result: "b" });
      yield* world.apply([{ op: "wait", job: "J1", to: "J2" }]);
      assert.include(
        yield* refusalOf(world.apply([{ op: "wait", job: "J2", to: "J1" }])),
        "waits for",
      );
    }),
  );
});

describe("a review", () => {
  it.effect("ends only by its reviewer, shows their words, and expires with the code", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      yield* world.says("修好并审一下");
      const { child: owner } = yield* world.delegate(WINDOW, "a", {
        name: "a",
        result: "a",
        conditions: ["不改表结构"],
      });
      yield* world.end(WINDOW);
      const review = yield* world.delegate(owner, "审查", { step: "review", review: true });
      assert.include(review.prepared!.brief("Look."), "不改表结构");
      assert.include(
        yield* refusalOf(world.jobs().reportSteps(owner, [{ key: "review", status: "done" }])),
        "its reviewer",
      );
      // A helper that is no reviewer does not end it either.
      const helper = yield* world.delegate(owner, "审查", { step: "review" });
      yield* world.end(helper.child, "completed", "looks fine");
      let step = itemsOf(yield* world.job("J1"), "step")[0]!;
      assert.equal(step.status, "running");
      yield* world.end(review.child, "completed", "必须改：漏了手机端。");
      step = itemsOf(yield* world.job("J1"), "step")[0]!;
      assert.equal(step.status, "done");
      assert.equal(step.body.verdict, "必须改：漏了手机端。");
      assert.include(yield* world.jobs().read(["J1"]), "必须改：漏了手机端。");

      // The code changes after it.
      world.folder.tree = "tree-2";
      yield* world.end(owner, "completed", "fixed", ["src/a.ts"]);
      assert.isTrue((yield* world.job("J1")).job.body.staleReview);
      const met = `i${itemsOf(yield* world.job("J1"), "condition")[0]!.id}`;
      yield* world.apply([{ op: "condition", job: "J1", item: met, as: "met", text: "ok" }]);
      const close = world.apply([{ op: "close", job: "J1" }]);
      assert.include(yield* refusalOf(close), "changed after its review");
      yield* world.apply([{ op: "review_ok", job: "J1", text: "只改了错字" }]);
      // Said of that code only.
      world.folder.tree = "tree-3";
      assert.include(yield* refusalOf(close), "changed after its review");
      yield* world.apply([{ op: "review_ok", job: "J1", text: "又一个错字" }]);
      yield* close;
      assert.equal((yield* world.job("J1")).job.state, "done");
    }),
  );

  it.effect("the window sends itself, and one that fails leaves the step failed", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const { child: owner } = yield* world.delegate(WINDOW, "a", { name: "a", result: "a" });
      yield* world.end(owner, "completed", "done", ["src/a.ts"]);
      assert.isTrue((yield* world.job("J1")).runs[0]!.wroteCode);
      const review = yield* world.delegate(WINDOW, "审查", { id: "J1", step: "r", review: true });
      assert.equal((yield* world.job("J1")).job.state, "running");
      yield* world.end(review.child, "failed");
      const job = yield* world.job("J1");
      assert.equal(itemsOf(job, "step")[0]?.status, "failed");
      assert.equal(job.job.state, "error");
      assert.equal(job.runs.filter((run) => run.role === "owner").length, 1);
    }),
  );
});

describe("who may review", () => {
  const reviewed = Effect.fnUntraced(function* () {
    const world = yield* makeJobWorld;
    const { child: owner } = yield* world.delegate(WINDOW, "a", { name: "a", result: "a" });
    const send = () => world.delegate(owner, "审查", { step: "review", review: true });
    const step = Effect.map(world.job("J1"), (job) =>
      itemsOf(job, "step").find(({ ref }) => ref === "review")!,
    );
    return { world, owner, send, step };
  });

  it.effect("not a reviewer that changed code, which needs a new one", () =>
    Effect.gen(function* () {
      const { world, owner, send, step } = yield* reviewed();
      const first = yield* send();
      world.threads.get(first.child)!.worktree = "/work/review";
      yield* world.end(first.child, "completed", "可以合并", ["src/a.ts"]);
      assert.equal((yield* step).status, "failed");
      assert.isUndefined((yield* step).body.verdict);
      yield* world.end(owner);
      const job = yield* world.job("J1");
      assert.equal(job.job.state, "error");
      assert.include(job.job.reason, "changed code itself");
      assert.include(
        yield* refusalOf(world.apply([{ op: "close", job: "J1" }])),
        "changed code itself",
      );
      assert.include(yield* world.jobs().read(["J1"]), "have a new thread review it");
      // The same thread asked again wrote that code all the same.
      yield* world.startRun(first.child, { text: "look again", createdBy: "agent" });
      yield* world.end(first.child, "completed", "可以合并");
      assert.equal((yield* step).status, "failed");
      const second = yield* world.delegate(WINDOW, "审查", {
        id: "J1",
        step: "review",
        review: true,
      });
      yield* world.end(second.child, "completed", "没问题");
      assert.equal((yield* step).status, "done");
      assert.equal((yield* step).body.verdict, "没问题");
      yield* world.apply([{ op: "close", job: "J1" }]);
      assert.equal((yield* world.job("J1")).job.state, "done");
    }),
  );

  it.effect("not a copy of a thread that wrote the code, nor a copy of that copy", () =>
    Effect.gen(function* () {
      const { world, owner, send, step } = yield* reviewed();
      yield* world.end(owner, "completed", "fixed", ["src/a.ts"]);
      yield* world.startRun(owner, { text: "have it reviewed", createdBy: "agent" });
      const { child: other } = yield* world.delegate(owner, "look", { step: "look" });
      const copy = yield* send();
      world.threads.get(other)!.copyOf = owner;
      world.threads.get(copy.child)!.copyOf = other;
      // Deleting the copy in between does not make the reviewer a stranger to the code.
      world.threads.get(other)!.deleted = true;
      yield* world.end(copy.child, "completed", "可以合并");
      assert.equal((yield* step).status, "failed");
      assert.include(yield* world.jobs().read(["J1"]), "a copy of a thread that wrote the code");
      // One started afresh by the same owner may.
      const fresh = yield* send();
      yield* world.end(fresh.child, "completed", "没问题");
      assert.equal((yield* step).status, "done");
    }),
  );

  it.effect("one in the owner's folder is judged by its own edits, not by the owner's", () =>
    Effect.gen(function* () {
      const { world, owner, send, step } = yield* reviewed();
      // Both work in the same folder at once, so both checkpoints hold what either changed.
      const calm = yield* send();
      yield* TestClock.adjust(Duration.minutes(1));
      yield* world.edits(calm.child, "tmp/probe.test.ts");
      yield* world.end(calm.child, "completed", "没问题", ["src/a.ts"]);
      assert.equal((yield* step).status, "done");
      const busy = yield* send();
      yield* TestClock.adjust(Duration.minutes(1));
      yield* world.edits(busy.child, "src/a.ts");
      yield* world.end(busy.child, "completed", "没问题", ["src/a.ts"]);
      assert.equal((yield* step).status, "failed");
      yield* world.end(owner);
      // Alone in it, whatever changed was its doing, by a command too.
      const alone = yield* world.delegate(WINDOW, "审查", {
        id: "J1",
        step: "review",
        review: true,
      });
      yield* TestClock.adjust(Duration.minutes(1));
      yield* world.end(alone.child, "completed", "没问题", ["src/a.ts"]);
      assert.equal((yield* step).status, "failed");
    }),
  );

  it.effect("is settled again when its changed files are only known after its end", () =>
    Effect.gen(function* () {
      const { world, send, step } = yield* reviewed();
      const review = yield* send();
      const thread = world.threads.get(review.child)!;
      thread.worktree = "/work/review";
      const run = yield* world.end(review.child, "completed", "可以合并");
      assert.equal((yield* step).status, "done");
      thread.checkpoints.splice(0, 1, { id: run.checkpointId, files: [{ path: "src/a.ts" }] });
      yield* world.jobs().reconcile(1);
      assert.equal((yield* step).status, "failed");
    }),
  );
});

describe("an owner's folder", () => {
  it.effect("is given back when the job ends, its owner changes or a week goes by", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      yield* world.says("两件事");
      const first = yield* world.delegate(WINDOW, "a", { name: "a", result: "a" });
      yield* world.end(first.child);
      yield* world.pass(3);
      assert.isEmpty(world.folder.released);
      yield* world.delegate(WINDOW, "again", { id: "J1" });
      yield* Effect.yieldNow;
      assert.deepEqual(world.folder.released, [1]);
      const second = yield* world.delegate(WINDOW, "b", { name: "b", result: "b" });
      yield* world.end(second.child);
      yield* world.apply([{ op: "close", job: "J2" }]);
      yield* Effect.yieldNow;
      assert.deepEqual(world.folder.released, [1, 2]);
      yield* TestClock.adjust(Duration.days(8));
      yield* world.jobs().releaseIdle;
      assert.deepEqual(world.folder.released, [1, 2, 1]);
    }),
  );
});

describe("a condition marked merged", () => {
  const merging = Effect.gen(function* () {
    const world = yield* makeJobWorld;
    const { child } = yield* world.delegate(WINDOW, "a", {
      name: "a",
      result: "a",
      conditions: [{ text: "合入且检查通过", proof: "merged" }],
    });
    const condition = Effect.map(world.job("J1"), (job) => itemsOf(job, "condition")[0]!);
    const met = Effect.fnUntraced(function* (text: string) {
      const item = `i${(yield* condition).id}`;
      return yield* world.apply([{ op: "condition", job: "J1", item, as: "met", text }]);
    });
    return { world, child, condition, met };
  });

  it.effect("is told by its mark, never by its words", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const { child } = yield* world.delegate(WINDOW, "a", {
        name: "a",
        result: "a",
        conditions: ["合并后检查首页文案", { text: "上线了", proof: "merged" }],
      });
      const conditions = Effect.map(world.job("J1"), (job) => itemsOf(job, "condition"));
      yield* world.pullRequest(child, 7, "merged");
      const [looked, merged] = yield* conditions;
      assert.deepEqual([looked!.status, merged!.status], ["unmet", "met"]);
      const item = `i${looked!.id}`;
      const text = "首页上看过了，是“新年快乐”";
      yield* world.apply([{ op: "condition", job: "J1", item, as: "met", text }]);
      assert.equal((yield* conditions)[0]!.status, "met");
    }),
  );

  it.effect("is merged again once the job that was done is reopened", () =>
    Effect.gen(function* () {
      const { world, child, condition } = yield* merging;
      yield* world.pullRequest(child, 7, "merged");
      yield* world.end(child);
      yield* world.apply([{ op: "close", job: "J1" }]);
      yield* TestClock.adjust(Duration.minutes(1));
      yield* world.apply([{ op: "reopen", job: "J1", text: "首页还是旧的" }]);
      yield* world.pass(2);
      assert.equal((yield* condition).status, "unmet");
      yield* TestClock.adjust(Duration.minutes(1));
      yield* world.pullRequest(child, 8, "merged");
      assert.equal((yield* condition).status, "met");
    }),
  );

  it.effect("is not met by a pull request whose checks failed, nor by the Bot's word", () =>
    Effect.gen(function* () {
      const { world, child, condition, met } = yield* merging;
      yield* world.pullRequest(child, 7, "merged", "failing");
      yield* world.pass(2);
      assert.equal((yield* condition).status, "unmet");
      assert.include(yield* refusalOf(met("14a7da2 在 main 上，检查通过")), "ticked by fwai");
      yield* world.pullRequest(child, 7, "merged", "passing");
      assert.equal((yield* condition).status, "met");
    }),
  );

  it.effect("is met by the commit where the work was merged without a pull request", () =>
    Effect.gen(function* () {
      const { world, condition, met } = yield* merging;
      world.folder.merged = ["14a7da2"];
      assert.include(yield* refusalOf(met("合好了")), "the commit");
      for (const invented of ["20261230 在 main 上，检查通过", "deadbee1 已合并，检查通过"]) {
        assert.include(yield* refusalOf(met(invented)), "git finds none");
      }
      yield* met("14a7da2 在本地 main 上，npm test 通过");
      assert.equal((yield* condition).status, "met");
    }),
  );

  it.effect("is met by the user's word where there is no repository to ask", () =>
    Effect.gen(function* () {
      const { world, condition } = yield* merging;
      world.folder.merged = null;
      const item = `i${(yield* condition).id}`;
      const met = { op: "condition", job: "J1", item, as: "met", text: "14a7da2 在 main" } as const;
      assert.include(yield* refusalOf(world.apply([met])), "no git repository");
      const said = "J1 我已经合好了，检查也过了";
      yield* world.says(said);
      yield* world.apply([{ ...met, quote: "我已经合好了" }]);
      assert.equal((yield* condition).status, "met");
      // Shown as the user's are all their words, never what the Bot made of them.
      assert.deepEqual(
        (yield* condition).body.evidence.map(({ by, text }) => [by, text]),
        [
          ["bot", "14a7da2 在 main"],
          ["user", said],
        ],
      );
    }),
  );
});

describe("work outside this computer", () => {
  const labels = { trigger: "agent:todo", taken: "agent:doing", human: "needs-human" };
  const issue = (
    open: boolean,
    names: ReadonlyArray<string>,
    pulls: ReadonlyArray<PullRequestFacts>,
  ) => ({
    type: "issue" as const,
    url: ISSUE,
    open,
    labels: names,
    pullRequests: pulls,
  });

  it.effect("is read four times an hour, and ticks the merge when it comes", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const { child } = yield* world.delegate(WINDOW, "a", {
        name: "a",
        result: "a",
        conditions: [{ text: "合入且检查通过", proof: "merged" }],
      });
      yield* world.end(child);
      yield* world.apply([{ op: "wait", job: "J1", url: ISSUE, labels, hours: 3 }]);
      world.outside.facts = [issue(true, ["agent:todo"], [])];
      yield* world.pass(60);
      assert.equal(world.outside.reads, 4);
      let job = yield* world.job("J1");
      assert.equal(job.job.state, "external");
      assert.equal(itemsOf(job, "wait")[0]?.body.seen, "not taken up yet");
      world.outside.facts = [issue(true, ["agent:doing"], [pull(40, "open")])];
      yield* world.pass(15);
      job = yield* world.job("J1");
      assert.equal(itemsOf(job, "output")[0]?.body.state, "open");
      assert.equal(world.wakes(), 0);
      world.outside.facts = [issue(false, [], [pull(40, "merged")])];
      yield* world.pass(15);
      job = yield* world.job("J1");
      assert.equal(itemsOf(job, "condition")[0]?.status, "met");
      assert.equal(itemsOf(job, "wait")[0]?.status, "arrived");
      // Nobody told the Bot, so it is woken once for it.
      yield* world.pass(3);
      assert.equal(world.wakes(), 1);
    }),
  );

  it.effect("that stands still, needs a person or cannot be read", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const { child } = yield* world.delegate(WINDOW, "a", { name: "a", result: "a" });
      yield* world.end(child);
      yield* world.apply([{ op: "wait", job: "J1", url: ISSUE, labels, hours: 3 }]);
      world.outside.facts = [issue(true, ["agent:todo"], [])];
      yield* world.pass(180);
      assert.equal(world.wakes(), 0);
      yield* world.pass(30);
      assert.equal(world.wakes(), 1);
      assert.equal((yield* world.job("J1")).job.state, "external");
      yield* world.end(WINDOW);
      const reads = world.outside.reads;
      world.outside.offline = true;
      yield* world.pass(60);
      assert.isBelow(world.outside.reads - reads, 4);
      assert.equal((yield* world.job("J1")).job.state, "external");
      world.outside.offline = false;
      world.outside.facts = [issue(true, ["needs-human"], [])];
      yield* world.pass(240);
      const wait = itemsOf(yield* world.job("J1"), "wait")[0]!;
      assert.equal(wait.status, "arrived");
      assert.include(wait.body.seen, "needs a person");
    }),
  );

  it.effect("and goes on after the job was dropped is watched to its end, then no more", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      yield* world.says("J1 不做了");
      const { child } = yield* world.delegate(WINDOW, "a", { name: "a", result: "a" });
      yield* world.end(child);
      yield* world.apply([{ op: "wait", job: "J1", url: ISSUE, labels }]);
      world.outside.fails = [ISSUE];
      yield* world.apply([
        { op: "close", job: "J1", as: "dropped", quote: "J1 不做了", why: "the only one" },
      ]);
      yield* world.end(WINDOW);
      assert.equal(itemsOf(yield* world.job("J1"), "wait")[0]?.status, "still_running");
      world.outside.facts = [issue(true, ["agent:doing"], [])];
      yield* world.pass(60);
      assert.equal(world.outside.reads, 4);
      world.outside.facts = [issue(false, [], [pull(41, "merged")])];
      yield* world.pass(15);
      yield* world.pass(3);
      const wake = world.sent.findLast((command) => command.type === "message.dispatch");
      assert.include(wake?.type === "message.dispatch" ? wake.text : "", "Tell your user");
      const { reads } = world.outside;
      yield* world.end(WINDOW);
      yield* world.pass(60);
      assert.equal(world.outside.reads, reads);
      assert.equal((yield* world.job("J1")).job.state, "dropped");
      // The Bot has told its user by then; nothing is left to wake it for.
      assert.equal(world.wakes(), 1);
    }),
  );

  it.effect("tells of each thing that ended, also days after the job was dropped", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const { child } = yield* world.delegate(WINDOW, "a", { name: "a", result: "a" });
      yield* world.end(child);
      const links = [51, 52].map((number) => `https://github.com/shop/web/pull/${number}`);
      yield* world.apply(links.map((url) => ({ op: "output" as const, job: "J1", url })));
      yield* world.says("J1 不做了");
      world.outside.fails = links;
      yield* world.apply([
        { op: "close", job: "J1", as: "dropped", quote: "J1 不做了", why: "the only one" },
      ]);
      yield* world.end(WINDOW);
      const ends = (number: number) => ({
        type: "pr" as const,
        url: links[number - 51]!,
        pullRequest: pull(number, "merged"),
      });
      yield* TestClock.adjust(Duration.days(3));
      world.outside.facts = [ends(51)];
      yield* world.pass(20);
      assert.equal(world.wakes(), 1);
      yield* world.end(WINDOW);
      world.outside.facts = [ends(51), ends(52)];
      yield* world.pass(20);
      assert.equal(world.wakes(), 2);
      yield* world.end(WINDOW);
      yield* world.pass(60);
      assert.equal(world.wakes(), 2);
    }),
  );

  it.effect("tells of all that ended at once, also when the server was off for days after", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const { child } = yield* world.delegate(WINDOW, "a", { name: "a", result: "a" });
      yield* world.end(child);
      const links = [51, 52].map((number) => `https://github.com/shop/web/pull/${number}`);
      yield* world.apply(links.map((url) => ({ op: "output" as const, job: "J1", url })));
      yield* world.says("J1 不做了");
      world.outside.fails = links;
      yield* world.apply([
        { op: "close", job: "J1", as: "dropped", quote: "J1 不做了", why: "the only one" },
      ]);
      yield* world.end(WINDOW);
      world.outside.facts = links.map((url, index) => ({
        type: "pr" as const,
        url,
        pullRequest: pull(51 + index, "merged"),
      }));
      yield* TestClock.adjust(Duration.minutes(20));
      yield* world.jobs().checkOutside;
      // Read, and off before the Bot could be told.
      yield* TestClock.adjust(Duration.days(2));
      yield* world.restart;
      yield* world.pass(1);
      const wake = world.sent.findLast((command) => command.type === "message.dispatch");
      const text = wake?.type === "message.dispatch" ? wake.text : "";
      for (const url of links) assert.include(text, url);
      yield* world.end(WINDOW);
      yield* world.pass(60);
      assert.equal(world.wakes(), 1);
    }),
  );
});
