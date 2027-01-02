import { assert, describe, it } from "@effect/vitest";
import {
  type FwaiJobAction,
  type FwaiJobsError,
  type FwaiJobsEvent,
  type OrchestrationV2ServerCommand,
  RuntimeRequestId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { itemsOf, withJob } from "./jobModel.ts";
import { newJob } from "./jobOperations.ts";
import { CLIENT, makeJobWorld, WINDOW } from "./jobWorld.testkit.ts";

type World = Effect.Success<typeof makeJobWorld>;
type Dispatch = Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>;

const messages = (world: World, prefix: string) =>
  world.sent.filter(
    (command): command is Dispatch =>
      command.type === "message.dispatch" && command.messageId.startsWith(prefix),
  );
const block = (id: number, label: string, options: ReadonlyArray<string>) =>
  ["```options", `id: ${id}`, `label: ${label}`, ...options.map((one) => `- ${one}`), "```"].join(
    "\n",
  );
const pick = (item: number, option: string) => ({
  item: `i${item}`,
  parts: [{ id: "answer", picks: [option] }],
});
const reasonOf = <A, R>(effect: Effect.Effect<A, FwaiJobsError, R>) =>
  Effect.map(Effect.flip(effect), (error) => error.reason);

/** J1 with an owner that ended, and a reply of the Bot that asks two things about it. */
const asking = Effect.gen(function* () {
  const world = yield* makeJobWorld;
  yield* world.says("结账太慢");
  const { child: owner } = yield* world.delegate(WINDOW, "结账变快", {
    name: "结账变快",
    result: "一秒以内",
  });
  yield* world.end(WINDOW);
  yield* world.end(owner);
  yield* world.report(owner);
  yield* world.end(
    WINDOW,
    "completed",
    `两种改法\n\n${block(1, "改法", ["改查询 (recommended)", "加缓存"])}\n\n${block(2, "上线", ["今天", "明天"])}`,
  );
  const [first, second] = itemsOf(yield* world.job("J1"), "question");
  return { world, owner, first: first!, second: second! };
});

/** The events of a client that is there while `body` runs, the snapshot first. */
const watching = Effect.fnUntraced(function* <E>(
  world: World,
  count: number,
  body: Effect.Effect<unknown, E>,
) {
  const events = yield* Effect.forkChild(
    world.feed().subscribe.pipe(Stream.take(count), Stream.runCollect),
  );
  yield* TestClock.adjust(Duration.millis(1));
  yield* body;
  yield* TestClock.adjust(Duration.seconds(1));
  return (yield* Fiber.join(events)) as ReadonlyArray<FwaiJobsEvent>;
});

describe("the list", () => {
  it.effect("comes whole once, then as what changed, close changes together", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const { child } = yield* world.delegate(WINDOW, "a", { name: "结账变快", result: "快" });
      yield* world.delegate(WINDOW, "b", { name: "换横幅", result: "新年" });
      const [first, next] = yield* watching(
        world,
        2,
        Effect.gen(function* () {
          yield* world.jobs().reportSteps(child, [{ key: "q", text: "查原因", status: "running" }]);
          yield* world.jobs().reportSteps(child, [{ key: "q", status: "done", note: "没走索引" }]);
        }),
      );
      assert.equal(first?.type, "snapshot");
      assert.deepEqual(
        first?.jobs.map(({ id, state }) => [id, state]),
        [
          ["J1", "running"],
          ["J2", "running"],
        ],
      );
      assert.deepInclude(first?.jobs[0]?.owner, { threadId: child, projectName: "店铺网站" });
      assert.equal(first?.counts.running, 2);
      assert.equal(next?.type, "changed");
      assert.deepEqual(
        next?.jobs.map(({ id, progress }) => [id, progress]),
        [["J1", "没走索引"]],
      );
      assert.isAbove(next!.jobs[0]!.version, first!.jobs[0]!.version);
    }),
  );

  it.effect("sends nothing when a check found nothing new", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      yield* world.delegate(WINDOW, "a", { name: "a", result: "a" });
      const events: Array<FwaiJobsEvent> = [];
      const client = yield* Effect.forkChild(
        world
          .feed()
          .subscribe.pipe(Stream.runForEach((event) => Effect.sync(() => void events.push(event)))),
      );
      yield* TestClock.adjust(Duration.millis(1));
      yield* world.pass(3);
      yield* Fiber.interrupt(client);
      assert.lengthOf(events, 1);
    }),
  );

  it.effect("counts a chain once, by the state it shows, and its pages hold the same rows", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const owners = [];
      for (const name of ["a", "b", "c"]) {
        owners.push((yield* world.delegate(WINDOW, name, { name, result: name })).child);
      }
      yield* world.apply([{ op: "chain", job: "J1", to: "J2" }]);
      yield* world.end(owners[0]!);
      yield* world.apply([{ op: "close", job: "J1", text: "好了" }]);
      yield* world.end(owners[2]!);
      yield* world.apply([{ op: "close", job: "J3", text: "好了" }]);
      const [first] = yield* watching(world, 1, Effect.void);
      const { total, ...states } = first!.counts;
      assert.deepInclude(states, { running: 1, done: 1, unread: 1 });
      assert.equal(total, 2);
      assert.equal(states.running! + states.done!, total);
      const { jobs } = yield* world.feed().older({ before: null, state: "done" });
      assert.deepEqual(
        jobs.map(({ id }) => id),
        ["J3"],
      );
    }),
  );

  it.effect("tells of an owner whose thread was deleted, also long after it ended", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const { child } = yield* world.delegate(WINDOW, "a", { name: "a", result: "a" });
      yield* world.end(child);
      yield* world.apply([{ op: "close", job: "J1", text: "好了" }]);
      const lastActiveAt = (yield* world.job("J1")).job.lastActiveAt;
      const [first, next] = yield* watching(world, 2, world.remove(child));
      assert.isDefined(first?.jobs[0]?.owner?.providerInstanceId);
      assert.deepEqual(next?.jobs[0]?.owner, { threadId: child });
      // What is open of it is read again when its version moves; to the user it is no news.
      assert.isAbove(next!.jobs[0]!.version, first!.jobs[0]!.version);
      assert.equal(next?.jobs[0]?.lastActiveAt, lastActiveAt);
      assert.equal(next?.jobs[0]?.state, "done");
    }),
  );

  it.effect("takes away a job that was none, and counts a chain as one row", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      for (const name of ["a", "b", "c"])
        yield* world.delegate(WINDOW, name, { name, result: name });
      yield* world.delegate(WINDOW, "stray");
      yield* world.apply([{ op: "chain", job: "J1", to: "J2" }]);
      const [first, next] = yield* watching(
        world,
        2,
        world.apply([{ op: "file", job: "J4", as: "none" }]),
      );
      assert.equal(first?.counts.running, 3);
      assert.equal(first?.counts.total, 3);
      assert.deepEqual(next?.type === "changed" ? next.removed : [], ["J4"]);
      assert.equal(next?.counts.running, 2);
    }),
  );

  it.effect(
    "shows a result the Bot said nothing of: it wakes the Bot, and is unread once done",
    () =>
      Effect.gen(function* () {
        const world = yield* makeJobWorld;
        const unread = Effect.map(world.feed().get("J1"), ({ job }) => job.unread === true);
        const work = Effect.fnUntraced(function* (
          job: { name: string; result: string } | { id: "J1" },
        ) {
          const { child } = yield* world.delegate(WINDOW, `做 ${JSON.stringify(job)}`, job);
          yield* world.end(WINDOW);
          yield* world.end(child);
          yield* world.report(child);
          const wakes = world.wakes();
          yield* world.end(WINDOW);
          yield* world.pass(3);
          assert.equal(world.wakes(), wakes + 1);
          yield* world.apply([{ op: "close", job: "J1", as: "done" }]);
          yield* world.end(WINDOW);
          assert.isTrue(yield* unread);
        });
        yield* work({ name: "核对库存", result: "对不上的列成表" });
        yield* world.act("J1", { type: "seen" });
        assert.isFalse(yield* unread);
        yield* world.act("J1", { type: "go_on" });
        yield* work({ id: "J1" });
      }),
  );

  it.effect("goes on once, however often the user presses it", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const { child } = yield* world.delegate(WINDOW, "库存", {
        name: "核对库存",
        result: "列成表",
      });
      yield* world.end(child);
      yield* world.end(WINDOW);
      const presses = Effect.fnUntraced(function* () {
        const wakes = world.wakes();
        yield* world.act("J1", { type: "go_on" });
        yield* world.act("J1", { type: "go_on" });
        return world.wakes() - wakes;
      });
      // Open, then taken up again from a list that still shows it as put aside.
      assert.equal(yield* presses(), 1);
      yield* world.act("J1", { type: "close", as: "parked" });
      yield* TestClock.adjust(Duration.minutes(1));
      assert.equal(yield* presses(), 1);
      // Later it is asked for anew.
      yield* TestClock.adjust(Duration.minutes(1));
      assert.equal(yield* presses(), 1);
    }),
  );

  it.effect("has the latest fifty that ended, and the older ones by the page", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      yield* world.store().save({
        creates: Array.from({ length: 120 }, (_, index) => {
          const judgment = index % 10 === 0 ? ("dropped" as const) : ("done" as const);
          const made = newJob({ name: `旧任务 ${index}`, result: "a", now: index });
          return {
            detail: withJob(made, { judgment, state: judgment, closedAt: index }),
            op: { id: `old-${index}`, kind: "open", actor: "bot" as const, at: index },
          };
        }),
      });
      // On one chain with a recent one: it comes along, however old.
      yield* world.act("J120", { type: "chain", to: "J1" });
      const [first] = yield* watching(world, 1, Effect.void);
      assert.lengthOf(first!.jobs, 51);
      assert.equal(first?.counts.done, 108);
      // J1 is on a chain that shows as done.
      assert.equal(first?.counts.dropped, 11);
      const seen = new Set(first!.jobs.map(({ id }) => id));
      let before = first?.type === "snapshot" ? first.older : null;
      while (before !== null) {
        const page = yield* world.feed().older({ before });
        for (const { id } of page.jobs) seen.add(id);
        before = page.older;
      }
      assert.equal(seen.size, 120);
      const dropped = yield* world.feed().older({ before: null, state: "dropped" });
      assert.lengthOf(
        dropped.jobs.filter(({ state }) => state === "dropped"),
        11,
      );
      assert.isNull(dropped.older);
      // Those the user has not opened are found however far back, and no others.
      assert.equal(first?.counts.unread, 108);
      yield* TestClock.adjust(Duration.minutes(1));
      yield* world.act("J5", { type: "seen" });
      let unread = yield* world.feed().older({ before: null, state: "unread" });
      const found = [...unread.jobs];
      while (unread.older !== null) {
        unread = yield* world.feed().older({ before: unread.older, state: "unread" });
        found.push(...unread.jobs);
      }
      // J1 is only there with the chain it is on.
      const ids = new Set(found.flatMap((job) => (job.unread === true ? [job.id] : [])));
      assert.equal(ids.size, 107);
      assert.isFalse(ids.has("J5"));
    }),
  );
});

describe("a question answered in the list", () => {
  it.effect("reaches the window as one message of the user, and closes there too", () =>
    Effect.gen(function* () {
      const { world, first, second } = yield* asking;
      const { job: listed, questions } = yield* world.feed().get("J1");
      assert.equal(listed.state, "waiting_for_user");
      assert.equal(listed.openQuestions, 2);
      assert.deepEqual(questions[0]?.parts[0]?.options, [
        { label: "改查询", recommended: true },
        { label: "加缓存" },
      ]);
      const answers = [pick(first.id, "改查询"), pick(second.id, "今天")];
      const { job } = yield* world.act("J1", { type: "answer", answers }, "both");
      assert.equal(job.openQuestions, 0);
      yield* world.act("J1", { type: "answer", answers }, "both");
      const sent = messages(world, "fwai-job-answer:");
      assert.lengthOf(sent, 1);
      assert.equal(sent[0]?.text, "改法：改查询\n上线：今天");
      assert.equal(sent[0]?.createdBy, "user");
      assert.equal(sent[0]?.originClientSessionId, CLIENT);
      assert.deepEqual(
        job.windowQuestions?.map(({ status, answer }) => [status, answer]),
        [
          ["answered", "改查询"],
          ["answered", "今天"],
        ],
      );
      assert.equal(
        yield* reasonOf(world.act("J1", { type: "answer", answers: [answers[0]!] })),
        "answered",
      );
    }),
  );

  it.effect("is sent after a crash that came in between, once", () =>
    Effect.gen(function* () {
      const { world, first } = yield* asking;
      world.refuses = true;
      yield* world.act("J1", { type: "answer", answers: [pick(first.id, "加缓存")] }, "cut-off");
      assert.isEmpty(messages(world, "fwai-job-answer:"));
      world.refuses = false;
      yield* world.restart;
      yield* world.jobs().sendAnswers;
      yield* world.restart;
      yield* world.jobs().sendAnswers;
      assert.deepEqual(
        messages(world, "fwai-job-answer:").map(({ commandId, text }) => [commandId, text]),
        [["fwai-job-answer:cut-off", "改法：加缓存"]],
      );
    }),
  );

  it.effect("is kept, but stirs nobody, once its job was put aside before it was sent", () =>
    Effect.gen(function* () {
      for (const as of ["parked", "dropped"] as const) {
        const { world, first } = yield* asking;
        world.refuses = true;
        yield* world.act("J1", { type: "answer", answers: [pick(first.id, "加缓存")] });
        yield* world.act("J1", { type: "close", as });
        world.refuses = false;
        yield* world.jobs().sendAnswers;
        yield* world.pass(5);
        yield* world.restart;
        yield* world.pass(5);
        assert.isEmpty(messages(world, "fwai-job-answer:"));
        assert.equal(world.wakes(), 0);
        const [question] = itemsOf(yield* world.job("J1"), "question");
        assert.equal(question?.body.answer, "加缓存");
      }
    }),
  );

  it.effect("goes out before anyone is woken, and settles a question that had no job", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      yield* world.says("改设置");
      yield* world.end(WINDOW, "completed", block(1, "改哪个？", ["A", "B"]));
      const [question] = itemsOf(yield* world.job("J1"), "question");
      world.refuses = true;
      yield* world.act("J1", { type: "answer", answers: [pick(question!.id, "A")] });
      yield* world.restart;
      yield* TestClock.adjust(Duration.minutes(5));
      world.refuses = false;
      yield* world.pass(1);
      assert.deepEqual(
        world.sent.map((command) => command.type === "message.dispatch" && command.text),
        ["改哪个？：A"],
      );
      assert.equal((yield* world.job("J1")).job.judgment, "filed");
    }),
  );

  it.effect("is not told once its job was put aside, also when that is taken up again", () =>
    Effect.gen(function* () {
      const { world, first } = yield* asking;
      world.refuses = true;
      yield* world.act("J1", { type: "answer", answers: [pick(first.id, "加缓存")] });
      yield* world.says("结账变快先放一放");
      yield* world.apply([
        { op: "close", job: "J1", as: "parked", quote: "结账变快先放一放", why: "the only one" },
      ]);
      world.refuses = false;
      yield* world.act("J1", { type: "go_on" });
      yield* world.pass(1);
      assert.isEmpty(messages(world, "fwai-job-answer:"));
    }),
  );

  it.effect("ends a question that had no job, too, when nobody is to answer it", () =>
    Effect.gen(function* () {
      const settle = [
        (world: World, item: string) =>
          world.act("J1", { type: "dismiss_question", item: item as never }),
        (world: World, item: string) =>
          world.apply([{ op: "answer", job: "J1", item: item as never, as: "withdrawn" }]),
      ];
      for (const by of settle) {
        const world = yield* makeJobWorld;
        yield* world.says("改设置");
        yield* world.end(WINDOW, "completed", block(1, "改哪个？", ["A", "B"]));
        yield* world.says("再说");
        const [question] = itemsOf(yield* world.job("J1"), "question");
        yield* by(world, `i${question!.id}`);
        assert.equal((yield* world.job("J1")).job.judgment, "filed");
      }
    }),
  );

  it.effect("goes to the request when a subagent's question tool asked", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const { child } = yield* world.delegate(WINDOW, "a", { name: "a", result: "a" });
      yield* world.ask(child, "ask-1", "选哪个？");
      const { questions } = yield* world.feed().get("J1");
      const [question] = questions;
      assert.equal(question?.threadId, child);
      const parts = [{ id: question!.parts[0]!.id, picks: ["B"] }];
      yield* world.act("J1", { type: "answer", answers: [{ item: question!.item, parts }] });
      const command = world.sent.find(({ type }) => type === "runtime-request.respond");
      assert.deepInclude(command, {
        threadId: child,
        requestId: RuntimeRequestId.make("ask-1"),
        answers: { [parts[0]!.id]: "B" },
        createdBy: "user",
      });
      // Put aside, the job must not have its thread set to work by an answer.
      yield* world.act("J1", { type: "close", as: "parked" });
      const again = { type: "answer", answers: [{ item: question!.item, parts }] } as const;
      assert.equal(yield* reasonOf(world.act("J1", again)), "ended");
    }),
  );

  it.effect("stays open while the user talks of something else, also behind a newer one", () =>
    Effect.gen(function* () {
      const { world, first, second } = yield* asking;
      const status = Effect.map(world.job("J1"), (detail) =>
        itemsOf(detail, "question").map((item) => item.status),
      );
      yield* world.says("顺便问一下，发票的税号加了吗？");
      yield* world.end(WINDOW, "completed", `加了。\n\n${block(1, "通知客户", ["要", "不要"])}`);
      yield* world.says("先不急");
      assert.deepEqual(yield* status, ["open", "open"]);
      assert.equal((yield* world.job("J1")).job.state, "waiting_for_user");
      // The older card is still there to be answered.
      yield* world.says("改法：加缓存\n上线：明天");
      assert.deepEqual(yield* status, ["answered", "answered"]);
      const answers = itemsOf(yield* world.job("J1"), "question").map(({ body }) => body.answer);
      assert.deepEqual(answers, ["加缓存", "明天"]);
      assert.notEqual(first.id, second.id);
    }),
  );
});

describe("a permission an agent of a job asks for", () => {
  it.effect("has the job wait for the user, and lets it go on once that is given", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const { child } = yield* world.delegate(WINDOW, "a", { name: "a", result: "a" });
      const { requests, items } = world.threads.get(child)!;
      requests.push({
        id: "may-i",
        kind: "command",
        status: "pending",
        createdAt: yield* DateTime.now,
        nodeId: "node",
      });
      items.push({
        type: "approval_request",
        requestId: "may-i",
        prompt: "API_KEY=abc123 npm test -- web/login.js",
      });
      yield* world.jobs().threadChanged(child);
      const asked = yield* world.feed().get("J1");
      assert.equal(asked.approvals[0]?.detail, "API_KEY=[hidden] npm test -- web/login.js");
      assert.equal(asked.job.state, "waiting_for_user");
      assert.deepEqual(
        asked.approvals.map(({ threadId, whatAs }) => [threadId, whatAs?.value]),
        [[child, "command"]],
      );
      requests[0] = { ...requests[0]!, status: "resolved" };
      yield* world.jobs().threadChanged(child);
      const after = yield* world.feed().get("J1");
      assert.equal(after.job.state, "running");
      assert.isEmpty(after.approvals);
    }),
  );
});

describe("what the user changes in the list", () => {
  it.effect("holds against the Bot, and not against what they did not see", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      yield* world.delegate(WINDOW, "a", { name: "a", result: "a", conditions: ["快"] });
      yield* world.act("J1", { type: "rename", name: "结账变快", was: "a" });
      const stale = { type: "rename", name: "别的", was: "a" } as const;
      assert.equal(yield* reasonOf(world.act("J1", stale)), "changed");
      const [condition] = itemsOf(yield* world.job("J1"), "condition");
      yield* world.act("J1", { type: "set_condition", item: `i${condition!.id}`, as: "withdrawn" });
      for (const op of [
        { op: "edit", job: "J1", name: "a" },
        { op: "condition", job: "J1", text: "快" },
      ] as const) {
        assert.isTrue(yield* Effect.isFailure(world.apply([op])));
      }
      const { job } = yield* world.job("J1");
      assert.equal(job.body.name, "结账变快");
    }),
  );

  it.effect("is passed on: a wish to the owner, or to the Bot when its folder is gone", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const { child } = yield* world.delegate(WINDOW, "a", { name: "a", result: "a" });
      yield* world.end(child);
      yield* world.act("J1", { type: "say", text: "用红色" });
      yield* world.end(child);
      world.folder.there = false;
      yield* world.act("J1", { type: "say", text: "加上税号" });
      const said = messages(world, "fwai-job-said:");
      assert.deepEqual(
        said.map(({ threadId, createdBy }) => [threadId, createdBy]),
        [
          [child, "user"],
          [WINDOW, "agent"],
        ],
      );
      assert.include(said[1]?.text, "加上税号");
      // Once each, although the owner's thread shows the message as well.
      assert.deepEqual(
        itemsOf(yield* world.job("J1"), "note").map(({ body }) => body.text),
        ["用红色", "加上税号"],
      );
    }),
  );

  it.effect("ends, parks and takes up a job, and a stopped one is left alone", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const { child } = yield* world.delegate(WINDOW, "a", {
        name: "a",
        result: "a",
        conditions: ["快"],
      });
      const state = Effect.map(world.job("J1"), ({ job }) => job.state);
      const acts = (action: FwaiJobAction) => world.act("J1", action);
      yield* acts({ type: "stop" });
      assert.equal(yield* state, "parked");
      assert.isTrue(
        world.sent.some((command) => command.type === "thread.stop" && command.threadId === child),
      );
      yield* world.end(child, "interrupted");
      yield* world.pass(10);
      assert.equal(world.wakes(), 0);
      yield* acts({ type: "go_on" });
      assert.equal((yield* world.job("J1")).job.judgment, "open");
      // Its owner goes on, and the Bot has nothing to see to.
      assert.deepEqual(
        messages(world, "fwai-job-ask:").map(({ threadId }) => threadId),
        [child],
      );
      // One put aside can be called off without taking it up first.
      yield* acts({ type: "close", as: "parked" });
      yield* acts({ type: "close", as: "dropped" });
      assert.equal(yield* state, "dropped");
      assert.equal(yield* reasonOf(acts({ type: "close", as: "parked" })), "ended");
      yield* acts({ type: "go_on" });
      const { job } = yield* acts({ type: "close", as: "done" });
      assert.isTrue(job.unread);
      assert.equal(itemsOf(yield* world.job("J1"), "condition")[0]?.status, "waived");
      const { lastActiveAt } = job;
      yield* TestClock.adjust(Duration.minutes(5));
      const { job: read } = yield* acts({ type: "seen" });
      assert.isUndefined(read.unread);
      assert.equal(read.lastActiveAt, lastActiveAt);
      assert.equal(yield* reasonOf(acts({ type: "say", text: "再加一个" })), "ended");
    }),
  );

  it.effect("takes a job off its chain for good, until they put it back", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      for (const name of ["a", "b"]) yield* world.delegate(WINDOW, name, { name, result: name });
      yield* world.apply([{ op: "chain", job: "J1", to: "J2" }]);
      yield* world.act("J2", { type: "unchain" });
      assert.isTrue(yield* Effect.isFailure(world.apply([{ op: "chain", job: "J1", to: "J2" }])));
      yield* world.act("J2", { type: "chain", to: "J1" });
      const { chain } = yield* world.feed().get("J2");
      assert.deepEqual(
        chain.map(({ id }) => id),
        ["J1", "J2"],
      );
    }),
  );

  it.effect("stops the helper of a step that was cancelled, and nobody else", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const { child: owner } = yield* world.delegate(WINDOW, "a", { name: "a", result: "a" });
      const { child: helper } = yield* world.delegate(owner, "看优惠券", { step: "coupons" });
      const { timeline, people } = yield* world.feed().get("J1");
      assert.deepInclude(timeline.find(({ kind }) => kind === "step")?.by, { threadId: helper });
      assert.deepEqual(
        people.map(({ role }) => role),
        ["owner", "helper"],
      );
      yield* world.act("J1", { type: "cancel_step", step: "coupons" });
      assert.deepEqual(
        world.sent.flatMap((command) => (command.type === "thread.stop" ? [command.threadId] : [])),
        [helper],
      );
      assert.equal(itemsOf(yield* world.job("J1"), "step")[0]?.status, "cancelled");
    }),
  );

  it.effect("says in codes what fwai wrote itself, and leaves the words of others alone", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const { child } = yield* world.delegate(WINDOW, "a", { name: "a", result: "a" });
      world.threads.get(child)!.requests.push({
        id: "may-i",
        kind: "command",
        status: "pending",
        createdAt: yield* DateTime.now,
        nodeId: "node",
      });
      yield* world.pass(10);
      const permission = { code: "permission", value: "command" };
      const asked = yield* world.feed().get("J1");
      assert.deepEqual(asked.job.reasonAs, [permission]);
      assert.deepEqual(asked.approvals[0]?.whatAs, permission);
      assert.equal(asked.approvals[0]?.what, "permission (command)");
      world.threads.get(child)!.requests.length = 0;
      const art = yield* world.delegate(child, "make the art", { step: "make the art" });
      yield* world.end(art.child, "failed", "断了");
      const step = "看一遍 mobile 端";
      const review = yield* world.delegate(child, step, { step, review: true });
      yield* world.edits(review.child, "a.ts");
      yield* world.end(review.child, "completed", "可以", ["a.ts"]);
      yield* world.end(child, "failed", "断了");
      yield* world.apply([{ op: "wait", job: "J1", until: "2027-01-05" }]);
      const failed = yield* world.feed().get("J1");
      // The reviewer that changed code has a reason with a semicolon of its own.
      assert.deepEqual(failed.job.reasonAs, [
        { code: "owner_failed" },
        { code: "step_failed", value: "make the art" },
        { code: "step_failed", value: "看一遍 mobile 端" },
      ]);
      assert.deepEqual(failed.waits[0]?.textAs, { code: "date", value: "2027-01-05" });
      assert.equal(failed.job.progress, "可以");
      yield* world.act("J1", { type: "rename", name: "结账", was: "a" });
      yield* world.apply([{ op: "wait", job: "J1", url: "https://x.test/pull/1", text: "合并" }]);
      assert.isUndefined((yield* world.feed().get("J1")).waits[1]?.textAs);
    }),
  );

  it.effect("shows what agents wrote without marks, and jobs by name", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const { child } = yield* world.delegate(WINDOW, "a", { name: "写日志", result: "a" });
      yield* world.jobs().reportSteps(child, [
        {
          key: "merge",
          text: "合并 **CHANGELOG.md**",
          status: "done",
          note: "J1 的 `write_faq` 见 [说明](/tmp/a(1).md)，J9 不动",
        },
      ]);
      yield* world.end(child, "completed", "## 结果\n**J1** is done");
      const { job, timeline } = yield* world.feed().get("J1");
      const step = timeline.find(({ kind }) => kind === "step");
      assert.equal(step?.text, "合并 CHANGELOG.md");
      assert.equal(step?.note, "“写日志” 的 write_faq 见 说明，J9 不动");
      assert.equal(job.progress, step?.note);
      assert.equal(timeline.find(({ kind }) => kind === "run")?.note, "结果 “写日志” is done");
    }),
  );

  it.effect("shows a step nobody finished as left open once its owner has ended", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const { child } = yield* world.delegate(WINDOW, "a", { name: "a", result: "a" });
      yield* world.jobs().reportSteps(child, [{ key: "art", text: "做图", status: "running" }]);
      const step = Effect.map(world.feed().get("J1"), ({ job, timeline }) => [
        timeline.find(({ kind }) => kind === "step")?.status,
        job.progress,
      ]);
      assert.deepEqual(yield* step, ["running", "做图"]);
      yield* world.end(child, "failed", "断了");
      assert.deepEqual(yield* step, ["left_open", "断了"]);
    }),
  );
});
