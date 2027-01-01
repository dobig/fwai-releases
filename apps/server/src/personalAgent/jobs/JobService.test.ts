import { assert, describe, it } from "@effect/vitest";
import type { FwaiJobOperation, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { changeItem, itemsOf, type JobDetail, withItem, withJob } from "./jobModel.ts";
import { outputOf } from "./jobOperations.ts";
import { makeJobWorld, WINDOW } from "./jobWorld.testkit.ts";

const CHECKOUT = {
  name: "结账变快",
  result: "结账页不再卡十几秒",
  conditions: ["结账不再卡", { text: "合入且检查通过", proof: "merged" as const }],
  aliases: ["付款页", "checkout slow"],
};
const OPTIONS = `两种改法，选哪个？

\`\`\`options
id: 1
label: 改法
question: 加缓存还是改查询？
- 加缓存
- 改查询 (recommended)
\`\`\``;

const step = (detail: JobDetail, key: string) =>
  itemsOf(detail, "step").find((item) => item.ref === key);
const condition = (detail: JobDetail, index: number) => itemsOf(detail, "condition")[index]!;
const refusalOf = <A, E extends { readonly message: string }>(effect: Effect.Effect<A, E>) =>
  Effect.flip(effect).pipe(Effect.map((error) => error.message));

describe("a job from start to end", () => {
  it.effect("five days: steps, a crashed helper, a question, a merge, a restart, then done", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      yield* world.says("结账有时要等十几秒，修好。另外发票上的店名错了。");
      const { child: owner, prepared } = yield* world.delegate(WINDOW, "结账变快", CHECKOUT);
      yield* world.delegate(WINDOW, "店名改对", { name: "店名改对", result: "发票抬头正确" });
      assert.include(prepared!.brief("Fix it."), 'You own the job "结账变快"');
      assert.include(prepared!.brief("Fix it."), "合入且检查通过");
      yield* world.end(WINDOW);
      assert.equal((yield* world.job("J1")).job.state, "running");

      yield* world.jobs().reportSteps(owner, [
        { key: "cause", text: "查原因", status: "running" },
        { key: "plan", text: "定方案", status: "planned" },
      ]);
      // A helper's failure is the owner's to deal with while it runs.
      const first = yield* world.delegate(owner, "查数据库", { step: "db" });
      yield* world.end(first.child, "failed");
      let job = yield* world.job("J1");
      assert.equal(step(job, "db")?.status, "failed");
      assert.equal(job.job.state, "running");
      const second = yield* world.delegate(owner, "查数据库", { step: "db" });
      job = yield* world.job("J1");
      assert.equal(step(job, "db")?.body.attempt, 2);
      assert.lengthOf(
        job.runs.filter((run) => run.status === "running"),
        2,
      );
      yield* world.end(second.child, "completed", "查询没走索引");
      yield* world.jobs().reportSteps(owner, [
        { key: "cause", status: "done", note: "没走索引" },
        { key: "plan", status: "done", note: "两种改法" },
      ]);
      yield* world.end(owner);
      assert.equal(step(yield* world.job("J1"), "db")?.body.note, "查询没走索引");

      // The question belongs to the job whose result led to it.
      yield* world.report(owner);
      yield* world.end(WINDOW, "completed", OPTIONS);
      job = yield* world.job("J1");
      assert.equal(job.job.state, "waiting_for_user");
      const askedAt = job.job.waitingSince;
      yield* TestClock.adjust(Duration.hours(4));
      yield* world.says("发票那个也加上税号");
      yield* world.end(WINDOW);
      job = yield* world.job("J1");
      assert.equal(job.job.state, "waiting_for_user");
      assert.equal(job.job.waitingSince, askedAt);

      yield* world.says("加缓存还是改查询？\n→ 改查询\n\n别动表结构，修好直接部署");
      job = yield* world.job("J1");
      assert.equal(itemsOf(job, "question")[0]?.body.answer, "改查询");
      yield* world.apply([
        { op: "note", job: "J1", quote: "别动表结构" },
        { op: "condition", job: "J1", text: "已部署", quote: "修好直接部署" },
      ]);
      yield* world.startRun(owner, { text: "改查询", createdBy: "agent", senderThreadId: WINDOW });
      yield* world.end(WINDOW);
      yield* world.pullRequest(owner, 31, "open");
      yield* world.end(owner);
      yield* world.report(owner);
      yield* world.apply([{ op: "wait", job: "J1", url: "https://github.com/shop/web/pull/31" }], {
        answers: false,
      });
      yield* world.end(WINDOW);
      assert.equal((yield* world.job("J1")).job.state, "external");
      yield* world.restart;
      assert.equal((yield* world.job("J1")).job.state, "external");

      yield* world.pullRequest(owner, 31, "merged");
      job = yield* world.job("J1");
      assert.equal(condition(job, 1).status, "met");
      assert.equal(itemsOf(job, "wait")[0]?.status, "arrived");
      const missing = yield* refusalOf(world.apply([{ op: "close", job: "J1" }]));
      assert.include(missing, "已部署");
      assert.include(missing, "结账不再卡");
      yield* world.apply([
        { op: "condition", job: "J1", item: `i${condition(job, 0).id}`, as: "met", text: "0.8 秒" },
        { op: "condition", job: "J1", item: `i${condition(job, 2).id}`, as: "met", text: "已上线" },
        { op: "close", job: "J1", text: "0.8 秒" },
      ]);
      job = yield* world.job("J1");
      assert.equal(job.job.state, "done");
      assert.isNull(job.job.seenAt);
      assert.equal(job.job.body.outcome, "0.8 秒");
    }),
  );

  it.effect(
    "steps one owner run did at once keep their own times, and none reported is no gap",
    () =>
      Effect.gen(function* () {
        const world = yield* makeJobWorld;
        const { child } = yield* world.delegate(WINDOW, "a", { name: "a", result: "a" });
        yield* world.jobs().reportSteps(child, [
          { key: "one", status: "running" },
          { key: "two", status: "running" },
        ]);
        yield* TestClock.adjust(Duration.minutes(5));
        yield* world.jobs().reportSteps(child, [{ key: "one", status: "done", note: "ok" }]);
        const steps = itemsOf(yield* world.job("J1"), "step");
        assert.equal(steps[0]!.endedAt! - steps[0]!.startedAt!, 300_000);
        assert.isNull(steps[1]!.endedAt);
        const quiet = yield* world.delegate(WINDOW, "b", { name: "b", result: "b" });
        yield* world.end(quiet.child, "completed", "it was a typo");
        const record = yield* world.jobs().read(["J2"]);
        assert.include(record, "it was a typo");
      }),
  );
});

describe("several things the user asks for at once", () => {
  const thing = (name: string) => ({ name, result: name, covers: [name] });

  it.effect("are a job each, on one chain when they are to stay together", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      yield* world.says("两件小事，这两件放一起：网页加一句标语；手机加一句标语");
      const both = { name: "两句标语", result: "两句标语", covers: ["网页标语", "手机标语"] };
      const refused = yield* refusalOf(world.delegate(WINDOW, "两句标语", both));
      assert.include(refused, "`together: true`");
      assert.isNull(yield* world.jobs().get(1));
      // One job for what is to be kept together is held against what they wrote, a single time.
      const one = { name: "两句标语", result: "两句标语", covers: ["两句标语两件小事放一起"] };
      const again = yield* refusalOf(world.delegate(WINDOW, "两句标语", one));
      assert.include(again, "这两件放一起");
      assert.isNull(yield* world.jobs().get(1));
      yield* TestClock.adjust(Duration.seconds(5));
      yield* world.delegate(WINDOW, "别的", thing("别的"));
      for (const name of ["网页标语", "手机标语", "手表标语"]) {
        yield* world.delegate(WINDOW, name, { ...thing(name), together: true });
      }
      const chains = Effect.forEach(["J1", "J2", "J3", "J4"], (id) =>
        Effect.map(world.job(id), ({ job }) => job.chainId),
      );
      assert.deepEqual(yield* chains, [null, 2, 2, 2]);
      // Another turn's are another group.
      yield* world.end(WINDOW);
      yield* world.says("再来两件，也放一起");
      yield* world.delegate(WINDOW, "五", { ...thing("五"), together: true });
      assert.isNull((yield* world.job("J5")).job.chainId);
      const { prepared } = yield* world.delegate(
        WINDOW,
        "六",
        { ...thing("六"), together: true },
        { sent: false },
      );
      assert.equal((yield* world.job("J5")).job.chainId, 5);
      yield* prepared!.undo;
      assert.isNull((yield* world.job("J5")).job.chainId);
    }),
  );

  it.effect("are on one chain also when two calls went out at once and one was refused", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      yield* world.says("两件小事，这两件放一起：网页加一句标语；手机加一句标语");
      yield* refusalOf(world.delegate(WINDOW, "网页标语", thing("网页标语")));
      yield* world.delegate(WINDOW, "手机标语", thing("手机标语"));
      yield* TestClock.adjust(Duration.seconds(5));
      yield* world.delegate(WINDOW, "网页标语", { ...thing("网页标语"), together: true });
      for (const id of ["J1", "J2"]) assert.equal((yield* world.job(id)).job.chainId, 1);
    }),
  );

  it.effect("are counted again once when one job is opened for them, however it is opened", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const open = (name: string) =>
        world.apply([{ op: "open" as const, name, result: name, conditions: [name] }]);
      for (const text of [
        "还有俩小活，放在一起管：docs/faq.md 加一条；docs/hours.md 加一句。写完直接合。",
        "把标题改了，再加个许可证，一起做",
        "先查登录，查完连着做注释",
        "Fix the title and add a licence, keep them together please.",
      ]) {
        yield* world.says(text);
        assert.include(yield* refusalOf(open("a")), "hand", text);
        yield* open("a");
        yield* world.end(WINDOW);
      }
      // Two groups in one message stay two.
      yield* world.says("网页两句放一起，手机两句放一起");
      for (const [name, together] of [
        ["一", "网页"],
        ["二", "手机"],
        ["三", "网页"],
        ["四", "手机"],
      ] as const) {
        yield* world.delegate(WINDOW, name, { ...thing(name), together });
      }
      const chains = yield* Effect.forEach(["J5", "J6", "J7", "J8"], (id) =>
        Effect.map(world.job(id), ({ job }) => job.chainId),
      );
      assert.deepEqual(chains, [5, 6, 5, 6]);
      // One thing in several places, or two that have nothing to do with each other.
      for (const text of [
        "把购物篮改叫购物车，网页和邮件都要改",
        "网页和手机的标题一起改成“示例商店”",
        "两件互不相关的事：加个页脚；查一下测试",
        "写好直接合，不用给我看",
      ]) {
        yield* world.end(WINDOW);
        yield* world.says(text);
        yield* open(text);
      }
    }),
  );
});

describe("what an owner is told and what it made", () => {
  it.effect("follows the language they write in, not the one of a card they pick from", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const language = Effect.fnUntraced(function* (owner: ThreadId) {
        yield* TestClock.adjust(Duration.minutes(1));
        return (yield* world.jobs().languageRule(owner)) ?? "";
      });
      yield* world.says("查一下登录为什么慢");
      const { child } = yield* world.delegate(WINDOW, "登录", { name: "登录慢", result: "变快" });
      const question = "Which of the two fixes do you want me to use for it?";
      yield* world.end(
        WINDOW,
        "completed",
        `\`\`\`options\nid: 1\nlabel: Fix\nquestion: ${question}\n- Add the cache to it\n- Fix the query\n\`\`\``,
      );
      yield* world.says(`${question}\n→ Add the cache to it`);
      assert.include(yield* language(child), "中文");
      // What they write to its owner counts, until they write again.
      yield* world.says("Please keep it simple and tell me when it is done.", child);
      assert.include(yield* language(child), "English");
      yield* world.says("手机那边也看一下");
      assert.include(yield* language(child), "中文");
    }),
  );

  it.effect("names the language the user writes in, and the job by its name", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      yield* world.says("查一下登录为什么慢");
      yield* world.says("ok");
      const { child, prepared } = yield* world.delegate(WINDOW, "Login", {
        name: "Slow login",
        result: "Fast login",
      });
      const brief = prepared!.brief("Look into it.");
      assert.include(brief, "in Chinese (中文)");
      assert.match(brief, /用中文写。$/u);
      assert.include((yield* world.jobs().reportSteps(child, [])).language, "Chinese");
      assert.include((yield* world.jobs().languageRule(child)) ?? "", "中文");
      yield* world.act("J1", { type: "stop" });
      const stop = world.sent.find((command) => command.type === "thread.stop");
      const reason = stop?.type === "thread.stop" ? stop.reason : "";
      assert.include(reason, "Slow login");
      assert.notMatch(reason ?? "", /J\d/u);
    }),
  );

  it.effect("registers the files it made once, but none of what a pull request holds", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const files = Effect.fnUntraced(function* (id: string) {
        return itemsOf(yield* world.job(id), "output").map(({ status, body }) => [
          body.type,
          body.url,
          body.text,
          status,
        ]);
      });
      const { child } = yield* world.delegate(WINDOW, "a", { name: "a", result: "a" });
      yield* world.end(child, "completed", "写好了 web/slogan.txt", ["web/slogan.txt"]);
      const made = ["file", "/work/web/slogan.txt", "slogan.txt", "active"];
      assert.deepEqual(yield* files("J1"), [made]);
      yield* world.apply([{ op: "output", job: "J1", url: "/work/web/slogan.txt", text: "标语" }]);
      yield* world.startRun(child, { text: "again", createdBy: "agent" });
      yield* world.end(child, "completed", "改了 web/slogan.txt", ["web/slogan.txt"]);
      assert.lengthOf(yield* files("J1"), 1);
      const { child: other } = yield* world.delegate(WINDOW, "b", { name: "b", result: "b" });
      yield* world.pullRequest(other, 3, "open");
      yield* world.end(other, "completed", "见 web/b.ts", ["web/b.ts"]);
      assert.deepEqual(
        (yield* files("J2")).map(([type]) => type),
        ["pr"],
      );
    }),
  );
});

describe("what those below an owner made", () => {
  it.effect("is the job's, also what a command wrote and a checkpoint tells only later", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const files = Effect.map(world.job("J1"), (job) =>
        itemsOf(job, "output").map(({ body }) => body.url),
      );
      const { child: owner } = yield* world.delegate(WINDOW, "a", { name: "a", result: "a" });
      const helper = (yield* world.delegate(owner, "挑颜色", { step: "color" })).child;
      const below = (yield* world.delegate(helper, "写说明")).child;
      const review = (yield* world.delegate(owner, "审查", { step: "r", review: true })).child;
      yield* world.edits(below, "docs/note.md");
      yield* world.end(below);
      yield* world.edits(helper, "docs/color.md");
      yield* world.end(helper);
      yield* world.end(review, "completed", "ok", ["docs/review.md"]);
      yield* world.end(owner, "completed", "写好了 mobile/empty.txt");
      const byTool = ["/work/docs/note.md", "/work/docs/color.md"];
      assert.deepEqual(yield* files, byTool);
      yield* world.captured(owner, ["docs/color.md", "mobile/empty.txt"]);
      assert.deepEqual(yield* files, [...byTool, "/work/mobile/empty.txt"]);
    }),
  );

  it.effect("is never a file that holds a secret, whoever names it", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      yield* world.delegate(WINDOW, "a", { name: "a", result: "a" });
      for (const url of ["/work/certs/a.PEM", "/work/credentials.json", "C:\\work\\id_rsa"]) {
        assert.include(
          yield* refusalOf(world.apply([{ op: "output", job: "J1", url }])),
          "holds a secret",
        );
      }
      // One an earlier version listed.
      const before = yield* world.job("J1");
      const listed = withItem(before, outputOf("/work/prod.env", "prod.env", 0));
      yield* world.store().save({ changes: [{ before, after: listed }] });
      yield* world.apply([{ op: "output", job: "J1", url: "/work/docs/a.md" }]);
      const { outputs } = yield* world.feed().get("J1");
      assert.deepEqual(
        outputs.map(({ url }) => url),
        ["/work/docs/a.md"],
      );
      assert.notInclude(yield* world.jobs().read(["J1"]), "prod.env");
    }),
  );
});

describe("an owner that stops", () => {
  it.effect("fails, goes on in the same thread, fails again and is replaced", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const { child: owner } = yield* world.delegate(WINDOW, "结账变快", CHECKOUT);
      yield* world.jobs().reportSteps(owner, [{ key: "cause", status: "done", note: "索引" }]);
      yield* world.end(owner, "failed");
      assert.equal((yield* world.job("J1")).job.state, "error");
      yield* world.startRun(owner, { text: "go on", createdBy: "agent" });
      assert.equal((yield* world.job("J1")).job.state, "running");
      assert.include(
        yield* refusalOf(world.delegate(WINDOW, "again", { id: "J1" })),
        "owner still runs",
      );
      yield* world.end(owner, "failed");
      const next = yield* world.delegate(WINDOW, "take over", { id: "J1" });
      assert.include(next.prepared!.brief("Go on."), "索引");
      assert.include(yield* refusalOf(world.jobs().reportSteps(owner, [])), "another owner");
      assert.include(yield* refusalOf(world.delegate(owner, "help")), "another owner");
      // The old owner's thread may run on; it changes nothing in the job.
      yield* world.startRun(owner, { text: "late", createdBy: "agent" });
      yield* world.end(owner, "failed");
      const job = yield* world.job("J1");
      assert.equal(job.job.state, "running");
      assert.equal(step(job, "cause")?.status, "done");
    }),
  );

  it.effect("a lost notice is found within a minute, also behind a waiting question", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const { child } = yield* world.delegate(WINDOW, "a", { name: "a", result: "a" });
      const other = yield* world.delegate(WINDOW, "b", { name: "b", result: "b" });
      yield* world.apply([{ op: "ask", job: "J2", text: "Which one?" }]);
      world.listen(false);
      yield* world.end(child, "failed");
      yield* world.end(other.child, "failed");
      assert.equal((yield* world.job("J1")).job.state, "running");
      yield* world.pass(1);
      assert.equal((yield* world.job("J1")).job.state, "error");
      const waiting = yield* world.job("J2");
      assert.equal(waiting.job.state, "waiting_for_user");
      assert.equal(waiting.runs[0]?.status, "failed");
    }),
  );

  it.effect("the server ends before or after the delegation is sent", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const lost = yield* world.delegate(WINDOW, "a", { name: "a", result: "a" }, { sent: false });
      const ran = yield* world.delegate(WINDOW, "b", { name: "b", result: "b" });
      // Its run is cut off by the restart and goes on by itself.
      const run = world.threads.get(ran.child)!.runs[0]!;
      world.listen(false);
      yield* world.end(ran.child, "interrupted");
      world.restarting.add(run.id);
      yield* TestClock.adjust(Duration.seconds(5));
      yield* world.restart;
      world.listen(true);
      const first = yield* world.job("J1");
      assert.equal(first.job.state, "error");
      assert.equal(first.job.reason, "its owner was never started");
      assert.equal((yield* world.job("J2")).job.state, "running");
      // The run that goes on for it starts while the first still counts as cut off.
      yield* world.startRun(ran.child, { text: "go on", createdBy: "agent" });
      assert.deepEqual(
        (yield* world.job("J2")).runs.map(({ status }) => status),
        ["stopped", "running"],
      );
      // The same call again counts once.
      assert.isNull(
        yield* world.jobs().prepareDelegation({
          callerThreadId: WINDOW,
          window: true,
          commandId: lost.commandId,
          title: "a",
          job: { name: "a", result: "a" },
        }),
      );
      const refused = yield* world.delegate(
        WINDOW,
        "c",
        { name: "c", result: "c" },
        { sent: false },
      );
      yield* refused.prepared!.undo;
      assert.isNull(yield* world.jobs().get(3));
      assert.isFalse(world.jobs().isOwner(refused.child));
    }),
  );

  it.effect("is the owner again when the one to replace it was refused", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const { child: owner } = yield* world.delegate(WINDOW, "a", { name: "a", result: "a" });
      // Its helper runs on, so the job shows the same before and after.
      yield* world.delegate(owner, "look", { step: "look" });
      yield* world.end(owner);
      const next = yield* world.delegate(WINDOW, "again", { id: "J1" }, { sent: false });
      assert.isFalse(world.jobs().isOwner(owner));
      yield* next.prepared!.undo;
      assert.isTrue(world.jobs().isOwner(owner));
      assert.isFalse(world.jobs().isOwner(next.child));
    }),
  );
});

describe("what waits", () => {
  it.effect("a subagent's question goes to who delegated it first, then to the user", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const { child: owner } = yield* world.delegate(WINDOW, "a", { name: "a", result: "a" });
      yield* world.ask(owner, "q1", "Drop the old table?");
      assert.equal((yield* world.job("J1")).job.state, "running");
      yield* world.startRun(WINDOW, {
        id: `message:delegated-task-question:${WINDOW}:q1`,
        text: "it asks",
        createdBy: "agent",
      });
      yield* TestClock.adjust(Duration.seconds(10));
      yield* world.jobs().reconcileOpen;
      assert.equal((yield* world.job("J1")).job.state, "running");
      yield* world.end(WINDOW);
      yield* world.pass(1);
      let job = yield* world.job("J1");
      assert.equal(job.job.state, "waiting_for_user");
      assert.equal(job.job.reason, "Drop the old table?");
      // The same request is answered from the owner's thread or the window.
      yield* world.answer(owner, "q1", "A");
      job = yield* world.job("J1");
      assert.equal(job.job.state, "running");
      assert.equal(itemsOf(job, "question")[0]?.body.answer, "A");
    }),
  );

  it.effect("what the user writes to the owner counts, and may answer the window's question", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const { child: owner } = yield* world.delegate(WINDOW, "a", CHECKOUT);
      const helper = yield* world.delegate(owner, "look", { step: "look" });
      yield* world.end(owner);
      yield* world.report(owner);
      yield* world.end(WINDOW, "completed", OPTIONS);
      assert.equal((yield* world.job("J1")).job.state, "waiting_for_user");
      yield* world.says("改查询", owner);
      let job = yield* world.job("J1");
      assert.equal(itemsOf(job, "question")[0]?.body.answer, "改查询");
      assert.equal(job.job.state, "running");
      assert.equal(job.job.judgment, "open");
      yield* world.says("也看看移动端", helper.child);
      job = yield* world.job("J1");
      assert.deepEqual(
        itemsOf(job, "note").map(({ body }) => [body.text, body.by, body.seenByOwner]),
        [
          ["改查询", "user", true],
          ["也看看移动端", "user", false],
        ],
      );
      const { newFromUser } = yield* world.jobs().reportSteps(owner, []);
      assert.deepEqual(newFromUser, ["也看看移动端"]);
      assert.isEmpty((yield* world.jobs().reportSteps(owner, [])).newFromUser);
    }),
  );

  it.effect(
    "questions no job is named for are kept as an unfiled job until answered or filed",
    () =>
      Effect.gen(function* () {
        const world = yield* makeJobWorld;
        yield* world.says("改设置");
        yield* world.end(WINDOW, "completed", OPTIONS);
        let job = yield* world.job("J1");
        assert.isTrue(job.job.unfiled);
        assert.equal(job.job.body.name, "加缓存还是改查询？");
        assert.equal(job.job.state, "waiting_for_user");
        // Asked again in a later reply, it stays one question.
        yield* world.says("还没想好");
        yield* world.end(WINDOW, "completed", `还差这个：\n\n${OPTIONS}`);
        assert.isNull(yield* world.jobs().get(2));
        // The Bot is asked where it belongs a single time, whatever it makes of it.
        yield* world.pass(3);
        assert.equal(world.wakes(), 1);
        const wake = world.sent.at(-1)!;
        assert.include(wake.type === "message.dispatch" ? wake.text : "", "op `file`");
        yield* world.end(WINDOW);
        yield* world.pass(30);
        assert.equal(world.wakes(), 1);
        yield* world.says("加缓存还是改查询？\n→ 加缓存");
        job = yield* world.job("J1");
        assert.equal(job.job.judgment, "filed");
      }),
  );
});

describe("a question asked for no job", () => {
  it.effect("is one, also twice in a turn that a job which is over led to", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      yield* world.says("发一版");
      const { child } = yield* world.delegate(WINDOW, "发版", { name: "发版", result: "发版" });
      yield* world.end(WINDOW);
      yield* world.end(child);
      yield* world.report(child);
      yield* world.apply([{ op: "close", job: "J1" }], { answers: false });
      const asks = "验证码文件还在。\n\n```options\nid: 1\nlabel: 旧文件\n- 删掉\n- 留着\n```";
      const run = yield* world.end(WINDOW, "completed", asks);
      world.threads.get(WINDOW)!.messages.push({
        ...world.threads.get(WINDOW)!.messages.at(-1)!,
        id: "reply:again",
        text: `另外，${asks}`,
      });
      yield* world.jobs().windowRunEnded(run);
      assert.isTrue((yield* world.job("J2")).job.unfiled);
      assert.isNull(yield* world.jobs().get(3));
    }),
  );
});

describe("where a question of the Bot's belongs", () => {
  const card = (label: string, question?: string, options = ["可以", "不行"]) =>
    [
      "```options",
      "id: 1",
      `label: ${label}`,
      ...(question === undefined ? [] : [`question: ${question}`]),
      ...options.map((option) => `- ${option}`),
      "```",
    ].join("\n");
  /** J1 结账变快 and J2 店名改对, whose owners have ended, in a window the user has written in. */
  const twoJobs = Effect.gen(function* () {
    const world = yield* makeJobWorld;
    yield* world.says("两件事");
    const first = yield* world.delegate(WINDOW, "结账变快", CHECKOUT);
    const second = yield* world.delegate(WINDOW, "店名改对", { name: "店名改对", result: "抬头" });
    yield* world.end(WINDOW);
    yield* world.end(first.child);
    yield* world.end(second.child);
    const asked = Effect.fnUntraced(function* (id: string) {
      return itemsOf(yield* world.job(id), "question").map(({ status, body }) => [
        body.text,
        body.source,
        status,
      ]);
    });
    return { world, first: first.child, second: second.child, asked };
  });

  it.effect("to the job it was announced for, however like another job's it is", () =>
    Effect.gen(function* () {
      const { world, asked } = yield* twoJobs;
      const asks = Effect.fnUntraced(function* (job: string, text: string, block: string) {
        yield* world.says("继续");
        yield* world.apply([{ op: "ask", job, text }]);
        yield* world.end(WINDOW, "completed", block);
      });
      yield* asks("J1", "结账改查询可以吗？", card("确认", "结账改查询可以吗？"));
      yield* asks("J2", "发票加税号可以吗？", card("确认", "发票加税号可以吗？"));
      // The same words and options, with no question of its own to tell them apart.
      yield* asks("J1", "上线", card("上线"));
      yield* asks("J2", "现在就上线吗", card("上线"));
      assert.deepEqual(yield* asked("J1"), [
        ["结账改查询可以吗？", "options", "open"],
        ["上线", "options", "open"],
      ]);
      assert.deepEqual(yield* asked("J2"), [
        ["发票加税号可以吗？", "options", "open"],
        ["上线", "options", "open"],
      ]);
      // The first asked again behind news of the other stays the first's.
      yield* world.report(world.threads.get(WINDOW)!.subagents[1]!.childThreadId as never);
      yield* world.end(WINDOW, "completed", `好了。\n\n${card("确认", "结账改查询可以吗？")}`);
      assert.lengthOf(yield* asked("J1"), 2);
      assert.lengthOf(yield* asked("J2"), 2);
    }),
  );

  it.effect(
    "to the job it was announced for in other words, not to the one that asks the same",
    () =>
      Effect.gen(function* () {
        const { world, asked } = yield* twoJobs;
        const same = card("确认", "现在就上线吗？");
        yield* world.says("继续");
        yield* world.apply([{ op: "ask", job: "J1", text: "现在就上线吗？" }]);
        yield* world.end(WINDOW, "completed", same);
        yield* world.says("继续");
        yield* world.apply([{ op: "ask", job: "J2", text: "店名今天就换？" }]);
        yield* world.end(WINDOW, "completed", same);
        const both = ["现在就上线吗？", "options", "open"];
        assert.deepEqual([yield* asked("J1"), yield* asked("J2")], [[both], [both]]);
      }),
  );

  it.effect("to the one announcement left, when a reply asks for two jobs at once", () =>
    Effect.gen(function* () {
      const { world, asked } = yield* twoJobs;
      yield* world.says("继续");
      yield* world.apply([{ op: "ask", job: "J1", text: "结账改查询可以吗？" }]);
      yield* world.apply([{ op: "ask", job: "J2", text: "抬头今天就换？" }]);
      yield* world.end(
        WINDOW,
        "completed",
        `${card("查询", "结账改查询可以吗？")}\n\n${card("时间", "什么时候换？").replace("id: 1", "id: 2")}`,
      );
      assert.deepEqual(yield* asked("J1"), [["结账改查询可以吗？", "options", "open"]]);
      assert.deepEqual(yield* asked("J2"), [["什么时候换？", "options", "open"]]);
      assert.isNull(yield* world.jobs().get(3));
    }),
  );

  it.effect("and is told in full when its card has only a short name for it", () =>
    Effect.gen(function* () {
      const { world } = yield* twoJobs;
      const asks = Effect.fnUntraced(function* (text: string | null, reply: string) {
        yield* world.says("继续");
        if (text !== null) yield* world.apply([{ op: "ask", job: "J1", text }]);
        yield* world.end(WINDOW, "completed", reply);
        const { job } = yield* world.job("J1");
        const reason = job.reason;
        yield* world.says("改法：可以");
        assert.equal((yield* world.job("J1")).job.waitingSince, null);
        return reason;
      });
      assert.equal(
        yield* asks("结账改查询还是加缓存？", `选一个。\n\n${card("改法")}`),
        "结账改查询还是加缓存？",
      );
      assert.equal(
        yield* asks(null, `**结账变快**查过了，要 5.2 秒。你想用哪种改法？\n\n${card("改法")}`),
        "你想用哪种改法？",
      );
      assert.equal(yield* asks(null, `结账变快查过了。\n\n${card("改法")}`), "改法");
    }),
  );

  it.effect("to the job its words, the wake, the answer or the Bot's own work point at", () =>
    Effect.gen(function* () {
      const { world, asked } = yield* twoJobs;
      const count = Effect.map(Effect.all([asked("J1"), asked("J2")]), (all) =>
        all.map((questions) => questions.length),
      );
      yield* world.says("怎么样了？");
      yield* world.end(WINDOW, "completed", `结账变快：有两种改法。\n\n${card("改法")}`);
      assert.deepEqual(yield* count, [1, 0]);
      yield* world.says("改法：可以");
      yield* world.end(WINDOW, "completed", `好。\n\n${card("先上测试环境？")}`);
      assert.deepEqual(yield* count, [2, 0]);
      yield* world.says("还有呢？");
      yield* world.apply([{ op: "note", job: "J2", text: "税号也要" }], { answers: false });
      yield* world.end(WINDOW, "completed", card("英文也改？"));
      assert.deepEqual(yield* count, [2, 1]);
      yield* world.act("J2", { type: "go_on" });
      yield* world.end(WINDOW, "completed", card("现在就改？"));
      assert.deepEqual(yield* count, [2, 2]);
      assert.isNull(yield* world.jobs().get(3));
    }),
  );
});

describe("nobody on a job", () => {
  it.effect("wakes the Bot twice, then shows it as failed without going back and forth", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const { child } = yield* world.delegate(WINDOW, "a", { name: "a", result: "a" });
      yield* world.end(child);
      yield* world.pass(1);
      assert.equal(world.wakes(), 0);
      yield* world.pass(2);
      assert.equal(world.wakes(), 1);
      const wake = world.sent.at(-1)!;
      assert.equal(wake.type === "message.dispatch" && wake.notification?.source.kind, "system");
      // It is not woken while it runs.
      yield* world.pass(10);
      assert.equal(world.wakes(), 1);
      yield* world.end(WINDOW);
      yield* world.pass(3);
      assert.equal(world.wakes(), 2);
      yield* world.end(WINDOW);
      yield* world.pass(3);
      const stalled = yield* world.job("J1");
      assert.equal(stalled.job.state, "error");
      yield* world.pass(30);
      assert.equal(world.wakes(), 2);
      assert.equal((yield* world.job("J1")).job.stateSince, stalled.job.stateSince);
      // Real progress starts the count again.
      yield* world.startRun(child, { text: "go on", createdBy: "agent" });
      assert.equal((yield* world.job("J1")).job.state, "running");
      yield* world.end(child);
      yield* world.pass(3);
      assert.equal(world.wakes(), 3);
    }),
  );

  it.effect("a check with nothing new changes neither the log nor when the job was active", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      yield* world.delegate(WINDOW, "a", { name: "a", result: "a" });
      const before = yield* world.job("J1");
      const { revision, content } = yield* world.jobs().list;
      yield* world.pass(20);
      const after = yield* world.job("J1");
      assert.equal(after.job.lastActiveAt, before.job.lastActiveAt);
      assert.isAbove(after.job.checkedAt, before.job.checkedAt);
      assert.deepEqual(
        [(yield* world.jobs().list).revision, (yield* world.jobs().list).content],
        [revision, content],
      );
      assert.equal(world.wakes(), 0);
    }),
  );

  it.effect("work outside every job is found and filed with what it holds", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      yield* world.delegate(WINDOW, "结账变快", CHECKOUT);
      const loose = yield* world.delegate(WINDOW, "查日志");
      assert.isTrue((yield* world.job("J2")).job.unfiled);
      yield* world.pullRequest(loose.child, 7, "open");
      yield* world.apply([{ op: "file", job: "J2", to: "J1" }]);
      let job = yield* world.job("J1");
      assert.equal(step(job, "查日志")?.status, "running");
      assert.lengthOf(itemsOf(job, "output"), 1);
      yield* world.end(loose.child, "completed", "没有报错");
      job = yield* world.job("J1");
      assert.equal(step(job, "查日志")?.body.note, "没有报错");
      assert.include(yield* world.jobs().read(["J2"]), "J1 结账变快");
      assert.notInclude((yield* world.jobs().list).text, "J2");
    }),
  );
});

describe("work that is no job", () => {
  it.effect("is not looked at every minute while it runs", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const { child } = yield* world.delegate(WINDOW, "查日志");
      assert.deepEqual(yield* world.minuteIds, [1]);
      yield* world.apply([{ op: "file", job: "J1", as: "none" }]);
      assert.isEmpty(yield* world.minuteIds);
      yield* world.end(child);
      yield* world.pass(5);
      assert.equal(world.wakes(), 0);
    }),
  );
});

describe("a condition, by who set it", () => {
  const FAST = {
    name: "结账变快",
    result: "结账页不再卡",
    conditions: [
      "页面不再卡",
      { text: "手机上也快", byUser: true as const },
      { text: "用户看过", proof: "user" as const },
    ],
  };
  const setup = Effect.gen(function* () {
    const world = yield* makeJobWorld;
    yield* world.says("结账慢，修好，手机上也要快。");
    yield* world.delegate(WINDOW, "结账变快", FAST);
    const item = (index: number) =>
      Effect.map(world.job("J1"), (job) => `i${condition(job, index).id}`);
    const set = Effect.fnUntraced(function* (index: number, op: Partial<FwaiJobOperation>) {
      return yield* world.apply([{ op: "condition", job: "J1", item: yield* item(index), ...op }]);
    });
    return { world, item, set };
  });

  it.effect("is the Bot's to withdraw, with why, when it set it", () =>
    Effect.gen(function* () {
      const { world, set } = yield* setup;
      yield* world.says("进度怎么样？");
      assert.include(yield* refusalOf(set(0, { as: "withdrawn" })), "Say in `text` why");
      const why = "卡的是网络，不是页面";
      const unnamed = world.apply([{ op: "condition", job: "J1", as: "withdrawn", text: why }]);
      assert.include(yield* refusalOf(unnamed), "Name the condition with `item`");
      yield* set(0, { as: "withdrawn", text: why });
      const withdrawn = condition(yield* world.job("J1"), 0);
      assert.equal(withdrawn.status, "withdrawn");
      assert.deepInclude(withdrawn.body.evidence.at(-1), { text: why, by: "bot" });
      assert.include(yield* world.jobs().read(["J1"]), why);
    }),
  );

  it.effect("the user set is theirs to withdraw, and no way round to done", () =>
    Effect.gen(function* () {
      const { world, set } = yield* setup;
      yield* world.says("进度怎么样？");
      const refused = yield* refusalOf(set(1, { as: "withdrawn", text: "不需要" }));
      assert.include(refused, "a condition they set");
      yield* set(0, { as: "withdrawn", text: "卡的是网络" });
      const done = yield* refusalOf(world.apply([{ op: "close", job: "J1", text: "好了" }]));
      assert.include(done, "手机上也快");
      assert.equal((yield* world.job("J1")).job.judgment, "open");
      yield* world.says("结账变快那个，手机上的不用管了");
      yield* set(1, { as: "withdrawn", quote: "手机上的不用管了" });
      assert.deepInclude(condition(yield* world.job("J1"), 1).body.evidence.at(-1), {
        by: "user",
      });
    }),
  );

  it.effect("set again: the Bot's by the Bot, one the user withdrew or waived on their word", () =>
    Effect.gen(function* () {
      const { world, item, set } = yield* setup;
      yield* world.says("结账变快那个，手机上的不用管了，用户看过那条也不用了");
      yield* set(0, { as: "withdrawn", text: "卡的是网络" });
      yield* set(1, { as: "withdrawn", quote: "手机上的不用管了" });
      yield* set(2, { as: "waived", quote: "用户看过那条也不用了" });
      yield* world.end(WINDOW, "completed", "好。");
      yield* world.says("进度怎么样？");
      const again = (text: string) => world.apply([{ op: "condition", job: "J1", text }]);
      const page = yield* item(0);
      yield* world.apply([
        { op: "condition", job: "J1", text: "页面不再卡" },
        { op: "condition", job: "J1", item: page, as: "met", text: "首页两秒内打开" },
      ]);
      const back = condition(yield* world.job("J1"), 0);
      assert.equal(back.status, "met");
      assert.deepInclude(back.body.evidence[0], { text: "卡的是网络", by: "bot" });
      assert.include(yield* refusalOf(again("手机上也快")), "your user withdrew it");
      assert.include(yield* refusalOf(again("用户看过")), "your user waived it");
    }),
  );

  it.effect("set again while it holds, keeps who set it and what proves it", () =>
    Effect.gen(function* () {
      const { world, set } = yield* setup;
      yield* world.says("进度怎么样？");
      yield* world.apply([
        { op: "condition", job: "J1", text: "手机上也快" },
        { op: "condition", job: "J1", text: "已合并", proof: "merged" },
      ]);
      yield* world.apply([{ op: "condition", job: "J1", text: "已合并", proof: "bot" }]);
      const job = yield* world.job("J1");
      assert.deepInclude(condition(job, 1).body, { source: "user" });
      assert.deepInclude(condition(job, 3).body, { source: "bot", proof: "system" });
      assert.include(yield* refusalOf(set(1, { as: "withdrawn", text: "不需要" })), "they set");
    }),
  );

  it.effect("takes who ticks it and who set it at every way in", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      yield* world.says("新年标语，合并后我自己看");
      yield* world.apply([
        {
          op: "open",
          name: "新年标语",
          result: "首页写着新年快乐",
          conditions: [
            { text: "已合并", proof: "merged" },
            { text: "我自己看过", proof: "user", byUser: true },
            "标语写好",
          ],
        },
      ]);
      yield* world.apply([{ op: "condition", job: "J1", text: "已部署", proof: "user" }]);
      const kept = itemsOf(yield* world.job("J1"), "condition").map(({ body }) => [
        body.source,
        body.proof,
      ]);
      assert.deepEqual(kept, [
        ["bot", "system"],
        ["user", "user"],
        ["bot", "bot"],
        ["bot", "user"],
      ]);
    }),
  );

  it.effect("the user withdrew is not set again by a reopen without their words", () =>
    Effect.gen(function* () {
      const { world, item, set } = yield* setup;
      yield* world.says("结账变快那个，手机上的不用管了");
      yield* set(1, { as: "withdrawn", quote: "手机上的不用管了" });
      yield* world.end(WINDOW, "completed", "好。");
      yield* world.says("进度怎么样？");
      yield* world.store().save({
        changes: [
          {
            before: yield* world.job("J1"),
            after: withJob(yield* world.job("J1"), { judgment: "done", closedAt: 0 }),
          },
        ],
      });
      const reopened = world.apply([{ op: "reopen", job: "J1", text: "手机上也快" }]);
      assert.include(yield* refusalOf(reopened), "your user withdrew it");
      const mobile = yield* item(1);
      const named = world.apply([{ op: "reopen", job: "J1", item: mobile }]);
      assert.include(yield* refusalOf(named), "your user withdrew it");
      yield* world.end(WINDOW, "completed", "好。");
      yield* world.says("结账变快那个，手机上还是要快");
      yield* world.apply([
        { op: "reopen", job: "J1", item: mobile, quote: "手机上还是要快" },
        { op: "condition", job: "J1", text: "页面还是卡", proof: "user" },
      ]);
      const job = yield* world.job("J1");
      assert.equal(condition(job, 1).status, "unmet");
      assert.deepInclude(condition(job, 1).body, { source: "user" });
      assert.deepInclude(condition(job, 1).body.evidence.at(-1), {
        text: "结账变快那个，手机上还是要快",
        by: "user",
      });
      assert.deepInclude(condition(job, 3).body, { proof: "user" });
    }),
  );

  it.effect("stored before proof was given is read and ticked as it was", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const { child } = yield* world.delegate(WINDOW, "a", {
        name: "a",
        result: "a",
        conditions: ["合入且检查通过", "页面不再卡"],
      });
      const before = yield* world.job("J1");
      const after = changeItem(before, condition(before, 0), {
        body: { source: "default", proof: "system" },
      });
      yield* world.store().save({ changes: [{ before, after }] });
      yield* world.pullRequest(child, 7, "merged");
      assert.equal(condition(yield* world.job("J1"), 0).status, "met");
      const item = `i${condition(yield* world.job("J1"), 1).id}`;
      yield* world.apply([{ op: "condition", job: "J1", item, as: "met", text: "0.8 秒" }]);
      assert.equal(condition(yield* world.job("J1"), 1).status, "met");
    }),
  );
});

describe("what the Bot may not do", () => {
  it.effect("invent the user's words, drop, waive or tick what fwai can see", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      yield* world.says("先不做了吧");
      yield* world.end(WINDOW);
      const { child } = yield* world.delegate(WINDOW, "a", CHECKOUT);
      yield* world.says("进度怎么样？");
      const merged = `i${condition(yield* world.job("J1"), 1).id}`;
      const refused: ReadonlyArray<readonly [FwaiJobOperation, string]> = [
        [{ op: "note", job: "J1", quote: "用红色" }, "exact words"],
        [{ op: "close", job: "J1", as: "dropped" }, "Only your user"],
        // Said, but not in the message this reply answers.
        [{ op: "close", job: "J1", as: "dropped", quote: "先不做了吧" }, "earlier message"],
        [
          { op: "condition", job: "J1", item: merged, as: "waived", quote: "不用" },
          "Only your user",
        ],
        [
          { op: "condition", job: "J1", item: merged, as: "met", text: "sure" },
          "name in `text` the commit",
        ],
        [{ op: "close", job: "J1" }, "its owner still runs"],
        [{ op: "wait", job: "J1", to: "J1" }, "waits for"],
      ];
      for (const [op, words] of refused) assert.include(yield* refusalOf(world.apply([op])), words);
      // One refused operation takes the others of its call with it.
      yield* refusalOf(
        world.apply([
          { op: "edit", job: "J1", name: "别的" },
          { op: "note", job: "J1", quote: "用红色" },
        ]),
      );
      assert.equal((yield* world.job("J1")).job.body.name, "结账变快");

      yield* world.says("结账变快，这个不要了");
      world.outside.fails.push("https://github.com/shop/web/issues/3");
      yield* world.pullRequest(child, 9, "open");
      const { results } = yield* world.apply([
        {
          op: "close",
          job: "J1",
          as: "dropped",
          quote: "结账变快，这个不要了",
          why: "the only one",
        },
      ]);
      assert.include(results[0], "pull/9");
      assert.include(results[0], "may still run");
      assert.deepEqual(
        world.sent.map((command) => command.type),
        ["delegated_task.completion-delivery.dispose", "thread.stop"],
      );
      assert.equal((yield* world.job("J1")).job.state, "dropped");
      yield* world.pass(5);
      assert.equal(world.wakes(), 0);
    }),
  );

  it.effect("a request under a thread whose record is gone waits for the user", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const { child: owner } = yield* world.delegate(WINDOW, "a", { name: "a", result: "a" });
      const { child: helper } = yield* world.delegate(owner, "look", { step: "look" });
      const at = yield* DateTime.now;
      world.threads.get(helper)!.requests.push({
        id: "may-i",
        kind: "command",
        status: "pending",
        createdAt: at,
        nodeId: "node",
      });
      world.threads.delete(owner);
      yield* world.jobs().reconcile(1);
      const { job } = yield* world.job("J1");
      assert.equal(job.state, "waiting_for_user");
      assert.include(job.reason, "permission");
    }),
  );
});
