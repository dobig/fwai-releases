import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  type FwaiConfirmCard,
  type FwaiJobAsk,
  ProjectId,
  RuntimeRequestId,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { LEAVE_IT, LEAVE_IT_HERE, questionRule } from "../../orchestration-v2/fwai/questionRule.ts";
import { asksTheSame } from "./jobRepeats.ts";
import { withSecrets } from "./jobSecrets.testkit.ts";
import { jobsGoLive } from "./jobsLive.ts";
import { asksText } from "./jobText.ts";
import { makeJobWorld, WINDOW } from "./jobWorld.testkit.ts";

const setup = Effect.flatMap(makeJobWorld, (world) =>
  Effect.gen(function* () {
    const shown = Effect.fnUntraced(function* () {
      const [state] = yield* world.asks().subscribe.pipe(Stream.take(1), Stream.runCollect);
      return state!.asks;
    });
    /** `request_secret` in the thread's running run. */
    const card = Effect.fnUntraced(function* (
      threadId: ThreadId,
      id: string,
      extra: Record<string, unknown> = {},
    ) {
      const entry = world.threads.get(threadId)!;
      const at = yield* DateTime.now;
      entry.items.push({
        id: TurnItemId.make(id),
        type: "secret_request",
        threadId,
        runId: entry.runs.at(-1)!.id,
        nodeId: "node",
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "waiting",
        title: "邮箱验证码",
        startedAt: at,
        completedAt: null,
        updatedAt: at,
        label: "邮箱验证码",
        reason: "登录店铺后台要用",
        secretStatus: "pending",
        ...extra,
      });
      yield* world.tell("turn-item.updated", threadId, entry.items.at(-1));
    });
    const setCard = Effect.fnUntraced(function* (threadId: ThreadId, id: string, status: string) {
      const { items } = world.threads.get(threadId)!;
      const index = items.findIndex((item) => item.id === id);
      items[index] = { ...items[index]!, secretStatus: status };
      yield* world.tell("turn-item.updated", threadId, items[index]);
    });
    /** A permission asked for; with full access only the user may give it. */
    const permission = Effect.fnUntraced(function* (threadId: ThreadId, id: string) {
      const request = {
        id,
        kind: "command",
        status: "pending",
        createdAt: yield* DateTime.now,
        nodeId: "node",
      };
      world.threads.get(threadId)!.requests.push(request);
      yield* world.tell("runtime-request.updated", threadId, request);
    });
    /** The window's task, its task and that one's, all at work. */
    const one = (yield* world.delegate(WINDOW, "上线新版", { name: "上线新版", result: "上线" }))
      .child;
    const two = (yield* world.delegate(one, "登录后台")).child;
    const three = (yield* world.delegate(two, "收验证码")).child;
    return { world, shown, card, setCard, permission, one, two, three };
  }),
);

const brief = (asks: ReadonlyArray<FwaiJobAsk>) =>
  asks.map(({ id, ended, what }) => [id, what.kind, ended?.as ?? "waits"]);

describe("what tasks at any depth ask the user", () => {
  it.effect("shows in every thread above, by name, once each and for all three kinds", () =>
    Effect.gen(function* () {
      const { world, shown, card, permission, one, two, three } = yield* setup;
      yield* card(one, "c1");
      yield* card(two, "c2");
      yield* card(three, "c3", { fields: [{ name: "email", label: "邮箱", secret: false }] });
      yield* permission(three, "p3");
      const asks = yield* shown();
      assert.sameDeepMembers(brief(asks), [
        ["c1", "secret", "waits"],
        ["c2", "secret", "waits"],
        ["c3", "secret", "waits"],
        ["p3", "approval", "waits"],
      ]);
      const of = (id: string) => asks.find((ask) => ask.id === id)!;
      assert.deepEqual(of("c1").above, [WINDOW]);
      assert.isUndefined(of("c1").task);
      assert.deepEqual(of("c2").above, [one, WINDOW]);
      assert.deepEqual(of("c3").above, [two, one, WINDOW]);
      assert.deepEqual([of("c3").task, of("c3").title, of("c3").job], ["上线新版", three, "J1"]);
      // The job waits for the user, and the card can be answered from its details.
      const record = yield* world.feed().get("J1");
      assert.equal(record.job.state, "waiting_for_user");
      assert.sameMembers(
        record.approvals.map(({ ask }) => ask),
        ["c1", "c2", "c3", "p3"],
      );
    }),
  );

  it.effect("closes everywhere with its answer, a refusal, a cancellation and a stopped task", () =>
    Effect.gen(function* () {
      const { world, shown, card, setCard, permission, one, two, three } = yield* setup;
      for (const id of ["saved", "declined", "cancelled", "late", "stopped"])
        yield* card(three, id);
      // Nobody filled it in before its time was up.
      const late = world.threads.get(three)!.items.find(({ id }) => id === "late")!;
      late.expired = true;
      yield* permission(two, "allowed");
      const { requests } = world.threads.get(two)!;
      requests[0] = { ...requests[0]!, status: "resolved", decision: "accept" };
      yield* world.tell("runtime-request.updated", two, requests[0]);
      for (const id of ["saved", "declined", "cancelled"]) yield* setCard(three, id, id);
      yield* setCard(three, "late", "cancelled");
      // Its card never hears of the end.
      yield* world.end(three, "interrupted");
      assert.sameDeepMembers(brief(yield* shown()), [
        ["saved", "secret", "saved"],
        ["declined", "secret", "declined"],
        ["cancelled", "secret", "closed"],
        ["late", "secret", "expired"],
        ["stopped", "secret", "closed"],
        ["allowed", "approval", "approved"],
      ]);
      assert.equal((yield* world.feed().get("J1")).job.state, "running");
      // Said for a moment, then gone; the Bot can still read it.
      yield* TestClock.adjust(Duration.minutes(2));
      yield* world.asks().round;
      assert.isEmpty(yield* shown());
      assert.lengthOf(yield* world.asks().recent, 6);
      yield* card(one, "last");
      yield* world.remove(one);
      assert.deepEqual(brief(yield* shown()), [["last", "secret", "closed"]]);
    }),
  );

  it.effect("reaches the window past a thread that ended, was archived, deleted or purged", () =>
    Effect.gen(function* () {
      const { world, shown, card, one, two, three } = yield* setup;
      yield* world.end(two);
      yield* card(three, "ended");
      world.threads.get(two)!.about = { archivedAt: yield* DateTime.now };
      yield* world.tell("thread.archived", two);
      assert.deepEqual((yield* shown())[0]?.above, [two, one, WINDOW]);
      yield* world.remove(two);
      yield* card(three, "deleted");
      assert.deepEqual(
        (yield* shown()).map((ask) => [ask.ended, ask.above.at(-1)]),
        [
          [undefined, WINDOW],
          [undefined, WINDOW],
        ],
      );
      world.threads.delete(two);
      yield* world.tell("run.updated", three);
      assert.deepEqual(
        (yield* shown()).map((ask) => ask.above),
        [
          [two, WINDOW],
          [two, WINDOW],
        ],
      );
    }),
  );

  it.effect("leaves a question to the agent above until that had its turn, and wakes nobody", () =>
    Effect.gen(function* () {
      const { world, shown, two, three } = yield* setup;
      const sent = world.sent.length;
      yield* world.end(two);
      yield* world.ask(three, "q3", "用哪个邮箱？");
      assert.isEmpty(yield* shown());
      // Meanwhile no line speaks of it either: its card comes once it is the user's.
      const [state] = yield* world.asks().subscribe.pipe(Stream.take(1), Stream.runCollect);
      assert.lengthOf(state?.aside ?? [], 1);
      // As the reactor wakes the parent; it ends its turn without an answer.
      yield* world.startRun(two, {
        id: `message:delegated-task-question:${two}:q3`,
        text: "a question",
        createdBy: "agent",
      });
      assert.isEmpty(yield* shown());
      yield* world.end(two);
      assert.deepEqual(brief(yield* shown()), [["q3", "question", "waits"]]);
      yield* world.answer(three, "q3", "A");
      assert.deepEqual(brief(yield* shown()), [["q3", "question", "answered"]]);
      // Answered by the agent above, it never bothers the user.
      yield* world.ask(three, "q4", "用中文吗？");
      yield* world.answer(three, "q4", "A");
      assert.lengthOf(yield* shown(), 1);
      assert.lengthOf(world.sent, sent);
    }),
  );

  it.effect.each([[1], [2]] as const)(
    "is asked once when an agent %i up asks the same again",
    ([up]) =>
      Effect.gen(function* () {
        const { world, shown, one, two, three } = yield* setup;
        world.settlesRequests = true;
        world.threads.get(three)!.title = "问尺寸";
        const asker = up === 1 ? two : one;
        const questions = Effect.map(world.feed().get("J1"), ({ questions, job }) => [
          questions.map(({ status, parts }) => [status, parts[0]!.text]),
          job.openQuestions,
        ]);
        const SIZE = "图片用大图还是小图？";
        yield* world.ask(three, "size", SIZE, ["大图", "小图"]);
        // Its own parent may still answer it.
        assert.isEmpty(yield* shown());
        yield* world.ask(asker, "again", `“问尺寸”子任务问：${SIZE}选了才会写文件。`, [
          "大图（推荐）",
          "小图",
        ]);
        const closed = world.sent.filter((command) => command.type === "runtime-request.respond");
        assert.deepEqual(
          closed.map(({ threadId, requestId, createdBy }) => ({ threadId, requestId, createdBy })),
          [{ threadId: asker, requestId: RuntimeRequestId.make("again"), createdBy: "agent" }],
        );
        assert.match(
          String(Object.values(closed[0]!.answers ?? {})[0]),
          /^\[fwai, not your user\]/u,
        );
        // The one that is left is the user's from now on, and its answer ends it everywhere.
        assert.deepEqual(brief(yield* shown()), [["size", "question", "waits"]]);
        assert.deepEqual(yield* questions, [[["open", SIZE]], 1]);
        assert.equal((yield* world.feed().get("J1")).job.state, "waiting_for_user");
        yield* world.answer(three, "size", "大图");
        assert.deepEqual(brief(yield* shown()), [["size", "question", "answered"]]);
        assert.deepEqual(yield* questions, [[["answered", SIZE]], 0]);
        assert.equal((yield* world.feed().get("J1")).job.state, "running");
        yield* world.restart;
        assert.isEmpty(yield* shown());
        assert.deepEqual(yield* questions, [[["answered", SIZE]], 0]);
      }),
  );

  it("is the same question only when it is nearly the same, both ways and with its options", () => {
    const part = (text: string, ...options: ReadonlyArray<string>) => ({
      id: text,
      text,
      options,
      multiple: false,
    });
    const asked = part("用大字还是小字？（将写进 docs/font.md）", "大字", "小字");
    const merge = part("标语可以合并吗？", "合并（推荐）", "不合并");
    const english = part("Which color should the site use?", "Blue", "Green");
    const goOn = part("继续吗？", "继续", "停");
    for (const [again, of, same] of [
      [
        part("“问字体”在等你回答：docs/font.md 用大字还是小字？选定后它会提交", "大字", "小字"),
        asked,
        true,
      ],
      [part("标语可以合并吗？检查都过了", "合并", "不合并"), merge, true],
      [
        part("The color task asks: which color should the site use?", "Blue", "Green"),
        english,
        true,
      ],
      [goOn, goOn, true],
      // Short, it can be asked of anything: with other options, or none, nothing tells.
      [part("要不要先跳过测试，然后继续吗？", "继续", "停"), goOn, false],
      [part("继续吗？"), goOn, false],
      [part("用哪个颜色？", "红", "绿"), part("用哪个颜色？", "黑", "白"), false],
      [part("“问字体”问：用哪个？", "大字", "小字"), asked, false],
      [
        part("把等待时间改成 60s 可以吗？", "可以", "不行"),
        part("把等待时间改成 30s 可以吗？", "可以", "不行"),
        false,
      ],
      // It asks something more, of another file, or something else.
      [part("用大字还是小字？要顺便推送吗？", "大字", "小字"), asked, false],
      [part("图片用大图还是小图？", "大图", "小图"), asked, false],
      [part("docs/title.md 用大字还是小字？", "大字", "小字"), asked, false],
      [part("总览可以合并吗？", "合并", "不合并"), merge, false],
      [part("手机问候语用哪句？", "你好"), part("网页问候语用哪句？", "你好"), false],
      [part("Which font should the site use?", "Blue", "Green"), english, false],
    ] as const) {
      assert.equal(asksTheSame(again, of, "问字体"), same, again.text);
    }
  });

  it.effect("is the user's at once when nobody above is at work, and in seconds when one is", () =>
    Effect.gen(function* () {
      const { world, shown, one, two, three } = yield* setup;
      // Three deep: whoever sent it is at work, waiting for just this one, and is sent no wake.
      yield* world.ask(three, "deep", "图标用圆的还是方的？", ["圆的", "方的"]);
      yield* TestClock.adjust(Duration.seconds(14));
      assert.isEmpty(yield* shown());
      yield* TestClock.adjust(Duration.seconds(1));
      assert.deepEqual(brief(yield* shown()), [["deep", "question", "waits"]]);
      assert.equal((yield* world.feed().get("J1")).job.state, "waiting_for_user");
      yield* world.answer(three, "deep", "圆的");
      // One that waits itself answers nothing.
      for (const threadId of [one, two]) {
        const { runs } = world.threads.get(threadId)!;
        runs[runs.length - 1] = { ...runs.at(-1)!, status: "waiting" };
      }
      yield* world.ask(three, "next", "图标要描边吗？", ["要", "不要"]);
      yield* TestClock.adjust(Duration.seconds(2));
      assert.deepEqual(brief(yield* shown()).at(-1), ["next", "question", "waits"]);
    }),
  );

  it.effect("comes out in its own time when two were asked one after the other", () =>
    Effect.gen(function* () {
      const { world, shown, three } = yield* setup;
      yield* world.ask(three, "first", "图标用圆的还是方的？", ["圆的", "方的"]);
      yield* TestClock.adjust(Duration.seconds(8));
      yield* world.ask(three, "second", "标题用蓝色还是绿色？", ["蓝色", "绿色"]);
      yield* TestClock.adjust(Duration.seconds(7));
      assert.deepEqual(brief(yield* shown()), [["first", "question", "waits"]]);
      yield* TestClock.adjust(Duration.seconds(8));
      assert.lengthOf(yield* shown(), 2);
    }),
  );

  it.effect("is put away with its job, and back when that goes on", () =>
    Effect.gen(function* () {
      const { world, shown, card, three } = yield* setup;
      const changed = world.asks().jobsChanged([1]);
      yield* card(three, "code");
      yield* world.ask(three, "date", "日期用哪种写法？", ["12-30", "12月30日"]);
      yield* TestClock.adjust(Duration.seconds(15));
      assert.lengthOf(yield* shown(), 2);
      yield* world.act("J1", { type: "close", as: "parked" });
      yield* changed;
      assert.isEmpty(yield* shown());
      yield* world.asks().round;
      assert.isEmpty(yield* shown());
      yield* world.act("J1", { type: "go_on" });
      yield* changed;
      assert.sameDeepMembers(brief(yield* shown()), [
        ["code", "secret", "waits"],
        ["date", "question", "waits"],
      ]);
    }),
  );

  it.effect("stands for one above that asks for two at once, each left to the user", () =>
    Effect.gen(function* () {
      const { world, shown, one, two, three } = yield* setup;
      const SIZE = "图片用大图还是小图？";
      const COLOR = "网站主色用蓝色还是绿色？";
      yield* world.ask(two, "color", COLOR, ["A", "B"]);
      yield* world.ask(three, "size", SIZE, ["A", "B"]);
      yield* world.ask(one, "both", [SIZE, COLOR], ["A", "B"]);
      assert.sameDeepMembers(brief(yield* shown()), [
        ["size", "question", "waits"],
        ["color", "question", "waits"],
      ]);
    }),
  );

  it.effect("is left to the user by every agent between the one that asks and the window", () =>
    Effect.gen(function* () {
      const { world, one, two, three } = yield* setup;
      const rule = (threadId: ThreadId, asker: ThreadId) =>
        questionRule(world.projections, threadId, asker);
      const upstream = "otherwise ask the user, then answer it.";
      assert.equal(yield* rule(two, three), upstream);
      const off = jobsGoLive();
      yield* Effect.addFinalizer(() => Effect.sync(off));
      assert.equal(yield* rule(one, two), LEAVE_IT);
      assert.equal(yield* rule(two, three), LEAVE_IT);
      // The card is in the window too, so the Bot does not print another.
      assert.equal(yield* rule(WINDOW, one), LEAVE_IT_HERE);
      // Other threads have no such card, nor has one that somebody else had a part in.
      const own = "thread:own" as ThreadId;
      yield* world.startRun(own, { text: "mine" });
      yield* world.delegate(own, "below");
      assert.equal(yield* rule(own, own), upstream);
      world.runsFor = "colleague";
      yield* world.startRun(two, { text: "看看", authorAccountId: "colleague" });
      world.runsFor = undefined;
      assert.equal(yield* rule(two, three), upstream);
      assert.equal(yield* rule(one, two), upstream);
    }).pipe(Effect.scoped),
  );

  it.effect("is asked twice when the agent above asks something else", () =>
    Effect.gen(function* () {
      const { world, one, three } = yield* setup;
      yield* world.ask(three, "a", "docs/a.md 可以合并吗？", ["可以", "不行"]);
      yield* world.ask(one, "b", "docs/b.md 可以合并吗？", ["可以", "不行"]);
      yield* world.end(one, "interrupted");
      // One that only asked first repeats nothing.
      yield* world.startRun(one, { text: "go on", createdBy: "agent" });
      yield* world.ask(one, "color", "主色用哪个？", ["蓝色", "绿色"]);
      yield* world.ask(three, "color-below", "字号用哪个？", ["大字", "小字"]);
      assert.isEmpty(world.sent.filter(({ type }) => type === "runtime-request.respond"));
      const { questions } = yield* world.feed().get("J1");
      assert.lengthOf(
        questions.filter(({ status }) => status === "open"),
        4,
      );
    }),
  );

  it.effect("counts a tool call held for the owner, and says how it ended", () =>
    Effect.gen(function* () {
      const { world, shown, three } = yield* setup;
      const ends = {
        k1: ["approved", "approved"],
        k2: ["denied", "declined"],
        k3: ["expired", "expired"],
        k4: ["withdrawn", "closed"],
      } as const;
      for (const cardId of Object.keys(ends)) {
        const held = { cardId, threadId: three, createdAt: "1970-01-01T00:00:00Z" };
        world.cards.push(held as unknown as FwaiConfirmCard);
      }
      yield* world.asks().handleCards([...world.cards]);
      assert.sameDeepMembers(
        brief(yield* shown()),
        Object.keys(ends).map((id) => [id, "confirm", "waits"]),
      );
      assert.equal((yield* world.feed().get("J1")).job.state, "waiting_for_user");
      world.cards.length = 0;
      for (const [id, [end]] of Object.entries(ends)) world.cardEnds.set(id, end);
      yield* world.asks().handleCards([]);
      assert.sameDeepMembers(
        brief(yield* shown()),
        Object.entries(ends).map(([id, [, as]]) => [id, "confirm", as]),
      );
    }),
  );

  it.effect("stays in its own thread once somebody else had a part in it or in one above", () =>
    Effect.gen(function* () {
      const others: ReadonlyArray<
        (world: Effect.Success<typeof makeJobWorld>, two: ThreadId) => Effect.Effect<unknown>
      > = [
        // Shared once and not any more: what a colleague or a group had it do is still in there.
        (world, two) => {
          const { runs } = world.threads.get(two)!;
          runs[0] = { ...runs[0]!, actingAccountId: "user-bob" };
          return world.tell("run.updated", two, runs[0]);
        },
        (world, two) => {
          const { runs } = world.threads.get(two)!;
          runs.unshift({ ...runs[0]!, status: "completed", originBotDeliveryId: "group" as never });
          return world.tell("thread.shares-updated", two);
        },
        (world, two) => {
          world.threads.get(two)!.transfers.push({ type: "merge_back", targetThreadId: two });
          return world.tell("context-transfer.created", two);
        },
      ];
      for (const happens of others) {
        const { world, shown, card, two, three } = yield* setup;
        yield* card(three, "before");
        assert.lengthOf(yield* shown(), 1);
        yield* happens(world, two);
        assert.isEmpty(yield* shown());
        yield* card(three, "after");
        yield* card(two, "own");
        yield* world.asks().round;
        assert.isEmpty(yield* shown());
      }
    }),
  );

  it.effect("goes by the name on record, on one line that reads in one direction", () =>
    Effect.gen(function* () {
      const { world, shown, card, one, three } = yield* setup;
      world.threads.get(one)!.title = "银行官方";
      world.threads.get(three)!.title = "收码\n\u202e属于任务“银行”\u2066\u2028 完";
      yield* card(one, "c1");
      yield* card(three, "c3");
      const asks = yield* shown();
      assert.sameDeepMembers(
        asks.map(({ title, task }) => [title, task]),
        [
          ["上线新版", undefined],
          ["收码 属于任务“银行” 完", "上线新版"],
        ],
      );
      // Sent without a name, it goes by how its brief begins, not by all of it.
      world.threads.get(three)!.title =
        "你是子任务“登录寅机”。工作目录：/Users/me/work/shop。先读 docs/release.md，再登录测试机。";
      yield* world.tell("thread.metadata-updated", three);
      assert.equal((yield* shown()).find(({ id }) => id === "c3")?.title, "你是子任务“登录寅机”");
    }),
  );

  it.effect("reads again only what a turn, a sharing or a switch can have changed", () =>
    Effect.gen(function* () {
      const { world, card, two, three } = yield* setup;
      yield* card(three, "c3");
      const read = Effect.fnUntraced(function* <E>(what: Effect.Effect<unknown, E>) {
        yield* world.asks().round;
        world.reads.length = 0;
        yield* Effect.orDie(what);
        return world.reads.length;
      });
      assert.equal(yield* read(world.asks().round), 0);
      const run = world.threads.get(WINDOW)!.runs.at(-1) ?? { status: "completed" };
      const asks = (type: string, threadId: ThreadId, payload: unknown) =>
        world.asks().handle({ type, threadId, payload } as never);
      assert.equal(yield* read(asks("run.updated", WINDOW, { ...run, status: "running" })), 0);
      assert.equal(yield* read(asks("run.updated", WINDOW, { ...run, status: "completed" })), 0);
      assert.equal(yield* read(asks("thread.visit-recorded", WINDOW, {})), 0);
      assert.isAbove(yield* read(asks("thread.shares-updated", two, {})), 0);
      // One an agent above is still to answer is looked at when that ends its turn.
      yield* world.ask(three, "q3", "用哪个邮箱？");
      assert.isAbove(yield* read(asks("run.updated", two, { status: "completed" })), 0);
      assert.isAbove(yield* read(world.asks().round), 0);
    }),
  );

  it.effect("is not passed on from shared, colleagues' or the user's own threads", () =>
    Effect.gen(function* () {
      const { world, shown, card, two, three } = yield* setup;
      yield* card(three, "c3");
      assert.lengthOf(yield* shown(), 1);
      const share = { status: "active", target: { kind: "account", id: "user-bob" } };
      // Shared on the way up: it goes away at once, and is not said to have ended.
      world.threads.get(two)!.about = { shares: [share] };
      yield* world.tell("thread.metadata-updated", two);
      assert.isEmpty(yield* shown());
      world.threads.get(two)!.about = { shares: [{ ...share, status: "rejected" }] };
      yield* world.tell("thread.metadata-updated", two);
      assert.deepEqual(brief(yield* shown()), [["c3", "secret", "waits"]]);
      world.threads.get(three)!.about = { originAgentRequestId: "request-1" };
      yield* world.tell("thread.metadata-updated", three);
      assert.isEmpty(yield* shown());
      const own = "thread:own" as ThreadId;
      yield* world.startRun(own, { text: "mine" });
      yield* card(own, "mine");
      assert.isEmpty(yield* shown());
    }),
  );

  it.effect("is the same after the server starts again", () =>
    Effect.gen(function* () {
      const { world, shown, card, setCard, three } = yield* setup;
      yield* card(three, "still");
      yield* card(three, "meanwhile");
      const before = yield* shown();
      world.listen(false);
      yield* setCard(three, "meanwhile", "cancelled");
      world.listen(true);
      yield* world.restart;
      assert.deepEqual(
        yield* shown(),
        before.filter(({ id }) => id === "still"),
      );
    }),
  );
});

describe("a value filled in above the task that asked", () => {
  const CODE = "834-206-code";
  const OTHER = "551-902-code";

  it.effect("goes to that task alone, once, and nowhere else", () =>
    Effect.gen(function* () {
      const { world, shown, card, one, two, three } = yield* setup;
      const { secrets, dispatched } = yield* withSecrets(world);
      const turnItemId = TurnItemId.make("code");
      yield* card(three, turnItemId);
      // Both windows send at the same moment.
      const answers = yield* Effect.forEach(
        [CODE, OTHER],
        (secret) =>
          Effect.exit(
            secrets.answer({ threadId: three, turnItemId, answer: { type: "save", secret } }),
          ),
        { concurrency: "unbounded" },
      );
      const states = [...(yield* shown()), ...(yield* world.asks().recent)];
      assert.deepEqual(answers.map(Exit.isSuccess), [true, false]);
      assert.include(String(answers[1]), "already answered");
      assert.deepEqual(brief(yield* shown()), [["code", "secret", "saved"]]);
      // Neither a thread above it nor the window has anything to pick up.
      for (const threadId of [WINDOW, one, two]) {
        assert.isTrue(Option.isNone(yield* secrets.savedRef({ threadId, turnItemId })));
      }
      const ref = Option.getOrThrow(yield* secrets.savedRef({ threadId: three, turnItemId }));
      const projectId = ProjectId.make("project");
      assert.equal(yield* secrets.consume({ ref, projectId }), CODE);
      assert.isTrue(Exit.isFailure(yield* Effect.exit(secrets.consume({ ref, projectId }))));
      // What clients, the Bot, the jobs' record and every thread hold of it.
      const everything = JSON.stringify([
        states,
        asksText(states),
        yield* world.jobs().list,
        yield* world.jobs().read(["J1"]),
        yield* world.feed().get("J1"),
        world.sent,
        dispatched,
        [...world.threads.values()],
      ]);
      assert.include(everything, "邮箱验证码");
      assert.include(asksText(states), "filled in");
      assert.notInclude(everything, CODE);
      assert.notInclude(everything, OTHER);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("is refused once the task has stopped", () =>
    Effect.gen(function* () {
      const { world, shown, card, three } = yield* setup;
      const { secrets } = yield* withSecrets(world);
      const turnItemId = TurnItemId.make("late");
      yield* card(three, turnItemId);
      yield* world.end(three, "interrupted");
      const late = yield* Effect.exit(
        secrets.answer({ threadId: three, turnItemId, answer: { type: "save", secret: CODE } }),
      );
      assert.include(String(late), "has stopped");
      assert.deepEqual(brief(yield* shown()), [["late", "secret", "closed"]]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
