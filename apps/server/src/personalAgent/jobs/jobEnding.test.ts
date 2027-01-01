import { assert, describe, it } from "@effect/vitest";
import type { FwaiJobOperation } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { itemsOf, questionsOf } from "./jobModel.ts";
import { makeJobWorld, WINDOW } from "./jobWorld.testkit.ts";

const SLOGANS = { name: "网站标语候选", result: "十条标语" };
const OVERVIEW = { name: "仓库总览", result: "总览" };
type Id = "J1" | "J2";
const WHY = "They mean the slogans, which I have just written about.";

/** Both at work; the Bot has answered since. */
const setup = Effect.gen(function* () {
  const world = yield* makeJobWorld;
  const minute = TestClock.adjust(Duration.minutes(1));
  yield* world.says("两件事，一个写标语，一个写总览");
  const { child: owner } = yield* world.delegate(WINDOW, "标语", SLOGANS);
  yield* world.delegate(WINDOW, "总览", OVERVIEW);
  yield* minute;
  yield* world.end(WINDOW, "completed", "两件都派出去了。");
  const says = (text: string) => Effect.andThen(minute, world.says(text));
  const judgment = (id: Id) => Effect.map(world.job(id), ({ job }) => job.judgment);
  const close = (job: Id, as: "dropped" | "parked", quote: string): FwaiJobOperation => ({
    op: "close",
    job,
    as,
    quote,
    why: WHY,
  });
  const refuses = Effect.fnUntraced(function* (op: FwaiJobOperation, about: string) {
    const refused = yield* Effect.flip(world.apply([op]));
    assert.include(refused.message, "options block", about);
  });
  const messagesSince = (before: number) =>
    world.sent
      .slice(before)
      .flatMap((command) => (command.type === "message.dispatch" ? [command] : []));
  /** Taken up again, in the job's menu or by the Bot on their words; what the Bot is told. */
  const goesOn = Effect.fnUntraced(function* (via: "menu" | "Bot") {
    if (via === "menu") {
      yield* world.act("J1", { type: "go_on" });
      return "";
    }
    yield* says("那个还是做吧");
    const { results } = yield* world.apply([
      { op: "reopen", job: "J1", quote: "那个还是做吧", why: WHY },
    ]);
    return results[0]!;
  });
  return { world, owner, says, judgment, close, refuses, messagesSince, goesOn };
});

describe("the user's word that drops, parks or takes up a job", () => {
  it.effect.each([
    ["dropped", "这个不要了"],
    ["parked", "它先别做了"],
    ["dropped", "标语那个放弃吧"],
    ["dropped", "网站标语候选不做了，仓库总览照常"],
    ["parked", "let it rest, see https://x.io/?q=1 for why"],
    // A question can ask for it: the Bot judges what it means.
    ["parked", "这个先别做了行吗？"],
    ["dropped", "标语那个放弃？"],
    ["dropped", "can we drop slogans?"],
    ["dropped", "标语放弃?总览照常"],
  ] as const)("is what the Bot takes it to mean, on record whole: %s %s", ([as, text]) =>
    Effect.gen(function* () {
      const { world, says, close, judgment } = yield* setup;
      yield* says(text);
      const { results } = yield* world.apply([close("J1", as, text)]);
      assert.include(results[0], "say in one sentence that “网站标语候选” is");
      assert.equal(yield* judgment("J1"), as);
      assert.equal(yield* judgment("J2"), "open");
      const { ending } = (yield* world.job("J1")).job.body;
      assert.deepInclude(ending, { words: text, why: WHY });
      assert.include(yield* world.jobs().read(["J1"]), text);
    }),
  );

  it.effect.each([
    ["a part", "这个先别做了行吗？", "这个先别做了"],
    ["a part", "标语那个放弃吧，先等等", "标语那个放弃吧"],
    ["a part", "今天做不完的话，标语那个放弃吧", "标语那个放弃吧"],
    ["a part", "小王发消息，标语那个放弃吧", "标语那个放弃吧"],
    ["not what they wrote", "好的", "标语放弃"],
  ] as const)("is none when it is %s: %s", ([, text, quote]) =>
    Effect.gen(function* () {
      const { world, says, close, refuses, judgment } = yield* setup;
      yield* says(text);
      yield* refuses(close("J1", "dropped", quote), text);
      const { why: _why, ...without } = close("J1", "dropped", text);
      yield* Effect.flip(world.apply([without]));
      assert.equal(yield* judgment("J1"), "open");
    }),
  );

  it.effect.each(["仓库总览放弃吧", "J2 放弃吧"])(
    "names another job, and which one it drops is still the Bot's to judge: %s",
    (text) =>
      Effect.gen(function* () {
        const { world, says, close, judgment } = yield* setup;
        yield* says(text);
        yield* world.apply([close("J1", "dropped", text)]);
        assert.equal(yield* judgment("J1"), "dropped");
      }),
  );

  it.effect("taken up again, may be a question too", () =>
    Effect.gen(function* () {
      const { world, says, close, judgment } = yield* setup;
      yield* says("这个先别做了行吗？");
      yield* world.apply([close("J1", "parked", "这个先别做了行吗？")]);
      yield* world.end(WINDOW, "completed", "好，先放着。");
      const text = "还是把它恢复吧，可以吗？";
      yield* says(text);
      yield* world.apply([{ op: "reopen", job: "J1", quote: text, why: WHY }]);
      assert.equal(yield* judgment("J1"), "open");
    }),
  );

  it.effect(
    "counts in the message being answered only, and what it waives is the Bot's to read",
    () =>
      Effect.gen(function* () {
        const { world, says, close, refuses } = yield* setup;
        const text = "这个不要了";
        yield* says(text);
        yield* world.end(WINDOW, "completed", "好。");
        yield* says("进度怎么样了");
        yield* refuses(close("J1", "dropped", text), "said before");
        yield* world.apply([{ op: "condition", job: "J1", text: "用户看过" }]);
        const [condition] = itemsOf(yield* world.job("J1"), "condition");
        const waives = {
          op: "condition",
          job: "J1",
          item: `i${condition!.id}`,
          as: "waived",
        } as const;
        // Words of an earlier message waive nothing.
        yield* Effect.flip(world.apply([{ ...waives, quote: text }]));
        yield* says("这个不用看了");
        yield* world.apply([{ ...waives, quote: "这个不用看了" }]);
        assert.equal(itemsOf(yield* world.job("J1"), "condition")[0]!.status, "waived");
      }),
  );

  it.effect("said again, is not of a job that had ended before", () =>
    Effect.gen(function* () {
      const { world, says } = yield* setup;
      const text = "网站标语候选那个写好以后直接合并到主分支";
      yield* says(text);
      yield* world.apply([{ op: "note", job: "J1", quote: text }]);
      yield* world.act("J1", { type: "close", as: "dropped" });
      yield* world.delegate(WINDOW, "标语", { name: "首页标语", result: "一条" });
      yield* says(text);
      yield* world.apply([{ op: "note", job: "J3", quote: text }]);
      assert.lengthOf(itemsOf(yield* world.job("J3"), "note"), 1);
    }),
  );
});

describe("a dropped or parked job taken up again", () => {
  it.effect.each([
    ["menu", "completed"],
    ["menu", "failed"],
    ["Bot", "completed"],
    ["Bot", "failed"],
  ] as const)("tells the Bot at once how it went: %s, %s", ([via, end]) =>
    Effect.gen(function* () {
      const { world, owner, says, close, messagesSince, goesOn } = yield* setup;
      yield* says("这个不要了");
      yield* world.apply([close("J1", "dropped", "这个不要了")]);
      yield* world.end(owner, "interrupted");
      yield* TestClock.adjust(Duration.minutes(1));
      yield* goesOn(via);
      const before = world.sent.length;
      yield* TestClock.adjust(Duration.minutes(3));
      // The user is in the middle of talking to the Bot about something else.
      yield* says("今天天气怎么样");
      yield* world.end(owner, end, "写好了，合并那一步被拦下了");
      const told = messagesSince(before).filter(({ threadId }) => threadId === WINDOW);
      assert.lengthOf(told, 1);
      assert.include(told[0]!.text, "J1 网站标语候选");
      assert.include(told[0]!.text, "合并那一步被拦下了");
      // Once: neither another look at the thread nor the next rounds say it again.
      yield* world.jobs().threadChanged(owner);
      yield* world.pass(1);
      assert.lengthOf(
        messagesSince(before).filter(({ threadId }) => threadId === WINDOW),
        1,
      );
    }),
  );

  it.effect("is not left alone because the user goes on talking", () =>
    Effect.gen(function* () {
      const { world, owner, says, messagesSince } = yield* setup;
      yield* world.end(owner);
      const before = world.sent.length;
      for (let minute = 0; minute < 8; minute += 1) {
        yield* world.end(WINDOW);
        yield* says("再说一件别的");
        yield* world.pass(1);
      }
      const told = messagesSince(before).filter(({ threadId }) => threadId === WINDOW);
      assert.isAtLeast(told.length, 1);
      assert.include(told[0]!.text, "J1 网站标语候选");
    }),
  );

  it.effect.each(["menu", "Bot"] as const)("is whole again, and its owner goes on: %s", (via) =>
    Effect.gen(function* () {
      const { world, owner, says, close, messagesSince, goesOn } = yield* setup;
      yield* world.jobs().reportSteps(owner, [
        { key: "a", text: "读旧标语", status: "done" },
        { key: "b", text: "写新标语", status: "running" },
      ]);
      yield* world.apply([
        { op: "ask", job: "J1", text: "要英文吗？" },
        { op: "wait", job: "J1", url: "https://github.com/shop/web/issues/1" },
      ]);
      const open = (yield* world.job("J1")).items.map(({ ref, status }) => [ref, status]);
      const halted = [{ url: "https://github.com/shop/web/issues/1", label: "agent:todo" }];
      world.outside.halted.push(...halted);
      world.outside.lost.push(halted[0]!.url);
      yield* says("这个不要了");
      yield* world.apply([close("J1", "dropped", "这个不要了")]);
      yield* world.end(owner, "interrupted");
      // Hours later, and with the server started again.
      yield* world.restart;
      yield* TestClock.adjust(Duration.hours(5));
      const before = world.sent.length;
      const line = yield* goesOn(via);
      const back = yield* world.job("J1");
      assert.equal(back.job.judgment, "open");
      assert.isNull(back.job.closedAt);
      assert.deepEqual(
        back.items.map(({ ref, status }) => [ref, status]),
        open,
      );
      assert.deepEqual(world.outside.restored, halted);
      // It was at work beside what it waited for, so it goes on; the Bot sees to what was lost.
      const [toOwner, toBot] = messagesSince(before);
      assert.equal(toOwner?.threadId, owner);
      const told = via === "menu" ? (toBot?.text ?? "") : line;
      assert.include(told, `could not be put back: ${halted[0]!.url}`);
      assert.lengthOf(messagesSince(before), via === "menu" ? 2 : 1);
      if (via === "Bot") {
        assert.include(line, "Its owner goes on already");
        assert.include(line, "say in one sentence that “网站标语候选” is taken up again");
      }
    }),
  );

  it.effect.each(
    (["dropped", "parked"] as const).flatMap((as) =>
      ([true, false] as const).flatMap((first) =>
        (["menu", "Bot"] as const).map((via) => [as, first, via] as const),
      ),
    ),
  )(
    "has the owner go on at once, %s, stopped by the Bot first: %s, by the %s",
    ([as, first, via]) =>
      Effect.gen(function* () {
        const { world, owner, says, close, messagesSince, goesOn } = yield* setup;
        yield* says("这个先不做了");
        // On staging the Bot always stopped its owner a second before it closed the job.
        if (first) yield* world.end(owner, "interrupted");
        yield* world.apply([close("J1", as, "这个先不做了")]);
        if (!first) yield* world.end(owner, "interrupted");
        const before = world.sent.length;
        yield* goesOn(via);
        const messages = messagesSince(before);
        assert.deepEqual(
          messages.map(({ threadId, senderThreadId }) => [threadId, senderThreadId]),
          [[owner, WINDOW]],
        );
        assert.include(messages[0]!.text, "wants it done after all");
        assert.isTrue((yield* world.job("J1")).runs.some(({ status }) => status === "running"));
        assert.include((yield* world.jobs().list).text, `was ${as}, user wants it done`);
        assert.include(yield* world.jobs().read(["J1"]), "Do not ask whether to drop");
        yield* says("算了，这个不要了");
        yield* world.apply([close("J1", "dropped", "算了，这个不要了")]);
        assert.notInclude(yield* world.jobs().read(["J1"]), "Do not ask whether to drop");
      }),
  );

  it.effect("stops what runs for it when it is put aside, and nobody who only waits for them", () =>
    Effect.gen(function* () {
      const { world, owner, says, close, goesOn } = yield* setup;
      const { child: helper } = yield* world.delegate(owner, "写第二版");
      const stopped = () =>
        world.sent.flatMap((command) => (command.type === "thread.stop" ? [command.threadId] : []));
      yield* says("它先别做了");
      yield* world.apply([close("J1", "parked", "它先别做了")]);
      assert.sameMembers(stopped(), [owner, helper]);
      for (const id of [helper, owner]) yield* world.end(id, "interrupted");
      yield* goesOn("menu");
      assert.isTrue((yield* world.job("J1")).runs.some(({ status }) => status === "running"));
      // It asks them something: the card is there again once they go on.
      yield* world.ask(owner, "which", "要英文吗？", ["要", "不要"]);
      yield* says("它先放一放");
      yield* world.apply([close("J1", "parked", "它先放一放")]);
      assert.lengthOf(stopped(), 2);
      yield* goesOn("menu");
      assert.equal(questionsOf(yield* world.job("J1")).at(-1)?.status, "open");
    }),
  );

  it.effect.each(["parked", "dropped"] as const)(
    "does not wake an idle owner with the end of its helper: %s",
    (as) =>
      Effect.gen(function* () {
        const { world, owner } = yield* setup;
        const { child: helper } = yield* world.delegate(owner, "写第二版");
        yield* world.end(owner);
        yield* world.act("J1", as === "parked" ? { type: "stop" } : { type: "close", as });
        const told = world.sent.flatMap((command) =>
          command.type === "delegated_task.completion-delivery.dispose"
            ? [[command.parentThreadId, command.commandId.includes(helper)]]
            : [],
        );
        assert.deepEqual(told, [[owner, true]]);
        assert.isTrue(
          world.sent.some(
            (command) => command.type === "thread.stop" && command.threadId === helper,
          ),
        );
      }),
  );

  it.effect("does not wake its owner with a helper that ended just before the user's stop", () =>
    Effect.gen(function* () {
      const { world, owner } = yield* setup;
      const { child: helper } = yield* world.delegate(owner, "写第二版");
      yield* world.end(owner);
      yield* world.end(helper);
      const [task] = world.threads.get(owner)!.subagents;
      Object.assign(task!, { status: "completed", completionDelivery: { state: "pending" } });
      yield* world.act("J1", { type: "stop" });
      assert.deepEqual(
        world.sent.flatMap((command) =>
          command.type === "delegated_task.completion-delivery.dispose"
            ? [[command.parentThreadId, command.taskId]]
            : [],
        ),
        [[owner, task!.id]],
      );
      assert.isFalse(world.sent.some(({ type }) => type === "thread.stop"));
    }),
  );

  it.effect("goes on after the user stopped or dropped it in its menu", () =>
    Effect.gen(function* () {
      const { world, owner, messagesSince, goesOn } = yield* setup;
      yield* world.act("J1", { type: "stop" });
      // At once, before its thread has said that it stopped.
      let before = world.sent.length;
      yield* goesOn("menu");
      assert.deepEqual(
        messagesSince(before).map(({ threadId }) => threadId),
        [owner],
      );
      yield* world.end(owner, "interrupted");
      assert.equal((yield* world.job("J1")).runs.at(-1)?.status, "running");
      // Put aside and then dropped, it still knows who was stopped.
      yield* world.act("J1", { type: "stop" });
      yield* world.act("J1", { type: "close", as: "dropped" });
      before = world.sent.length;
      yield* goesOn("menu");
      assert.deepEqual(
        messagesSince(before).map(({ threadId }) => threadId),
        [owner],
      );
    }),
  );

  it.effect("needs the Bot when nobody can go on, and nobody while it waits", () =>
    Effect.gen(function* () {
      const { world, owner, says, close, messagesSince, goesOn } = yield* setup;
      const told = Effect.fnUntraced(function* () {
        const before = world.sent.length;
        yield* goesOn("menu");
        return messagesSince(before);
      });
      // Its owner had ended by itself: the next move is the Bot's.
      yield* world.end(owner, "completed", "写好了");
      yield* world.act("J1", { type: "close", as: "dropped" });
      const [idle, ...more] = yield* told();
      assert.isEmpty(more);
      assert.equal(idle?.threadId, WINDOW);
      assert.include(idle?.text ?? "", "Nobody is at it");
      yield* world.startRun(owner, { text: "再改改", createdBy: "agent" });
      yield* world.apply([{ op: "ask", job: "J1", text: "要英文吗？" }]);
      yield* says("它先别做了");
      yield* world.end(owner, "interrupted");
      yield* world.apply([close("J1", "parked", "它先别做了")]);
      // It waits for the user's answer.
      assert.isEmpty(yield* told());
      const [asked] = questionsOf(yield* world.job("J1"));
      yield* world.apply([{ op: "answer", job: "J1", item: `i${asked!.id}`, as: "withdrawn" }]);
      yield* says("还是先别做");
      yield* world.apply([close("J1", "parked", "还是先别做")]);
      world.folder.there = false;
      const [gone, ...others] = yield* told();
      assert.isEmpty(others);
      assert.equal(gone?.threadId, WINDOW);
      assert.include(gone?.text ?? "", "Its owner cannot go on");
      assert.include(gone?.text ?? "", "Do not ask whether to drop or park it");
    }),
  );
});
