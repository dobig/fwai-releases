import { assert, describe, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { checkUserWords } from "../../mcp/fwai/jobs/userWords.ts";
import { itemsOf, type JobDetail, questionsOf } from "./jobModel.ts";
import { handleJobEvent } from "./JobWatcher.ts";
import { jobsNamedIn, USER_MESSAGES_READ } from "./jobUserWords.ts";
import { jobsGoLive } from "./jobsLive.ts";
import { checkUnread, turnOver } from "./jobWordsSent.ts";
import { makeJobWorld, WINDOW } from "./jobWorld.testkit.ts";

const NONE = "还没有用户同意，不能合并、推送或部署";
const SPOON = "勺子说明";
const PLATE = "碟子说明";
const minute = TestClock.adjust(Duration.minutes(1));

/** Two jobs whose owners ask with a card that is not marked as consent, as Haiku's never were. */
const setup = Effect.gen(function* () {
  const world = yield* makeJobWorld;
  world.settlesRequests = true;
  yield* world.says("写两份说明，一份勺子，一份碟子");
  const { child: spoon } = yield* world.delegate(WINDOW, "勺子", { name: SPOON, result: "a" });
  const { child: plate } = yield* world.delegate(WINDOW, "碟子", { name: PLATE, result: "b" });
  // What an owner has still to read is kept by thread, and the next test has the same ones.
  yield* Effect.addFinalizer(() => Effect.sync(() => [spoon, plate].forEach(turnOver)));
  yield* minute;
  yield* world.end(WINDOW, "completed", "两份都在写。");
  yield* minute;
  const asks = (child: ThreadId, name: string) =>
    Effect.andThen(
      world.ask(child, `merge ${name}`, `${name}写好了，要合并到 main 吗？`, ["合并", "先不合"]),
      minute,
    );
  const says = (text: string) => Effect.andThen(minute, world.says(text));
  const runId = () => world.threads.get(WINDOW)!.runs.at(-1)!.id;
  /** The Bot sends an owner the user's words. */
  const passes = (child: ThreadId, words: string) =>
    Effect.suspend(() => world.jobs().passUserWords(child, `用户说：“${words}”`, runId()));
  /** What the Bot is told once it sent them. */
  const apart = (child: ThreadId, words: string) =>
    Effect.suspend(() => world.jobs().passedApart(child, `用户说：“${words}”`, runId()));
  /** What the Bot reads with the jobs in this turn. */
  const facts = () => Effect.suspend(() => world.jobs().askedFacts(runId()));
  const under = (child: ThreadId) =>
    Effect.map(world.jobs().consentFor(child), (consent) => consent!.text);
  /** What went to the questions of the owners: the words, and what fwai put under them. */
  const given = () =>
    world.sent.flatMap((command) =>
      command.type === "runtime-request.respond"
        ? Object.values(command.answers ?? {}).map((answer) => {
            const [words, ...context] = String(answer).split("\n\n");
            return { request: String(command.requestId), words, context: context.join("\n\n") };
          })
        : [],
    );
  const sent = () => given().map(({ request, words }) => [request, words]);
  const waits = Effect.fnUntraced(function* (job: string) {
    return questionsOf(yield* world.job(job)).some(({ status }) => status === "open");
  });
  const openOf = Effect.fnUntraced(function* (job: string) {
    return questionsOf(yield* world.job(job)).flatMap(({ id, status }) =>
      status === "open" ? [`i${id}`] : [],
    );
  });
  /** The Bot answers the job's first open question with the words. */
  const answers = Effect.fnUntraced(function* (job: string, quote: string) {
    const [item] = yield* openOf(job);
    return yield* world.apply([{ op: "answer", job, item: item!, quote }]);
  });
  /** The user's words on the job's record. */
  const said = Effect.fnUntraced(function* (job: string) {
    return itemsOf(yield* world.job(job), "note").flatMap(({ status, body }) =>
      status === "active" && body.by === "user" ? [body.text] : [],
    );
  });
  return {
    world,
    spoon,
    plate,
    asks,
    says,
    runId,
    passes,
    apart,
    facts,
    under,
    given,
    sent,
    waits,
    openOf,
    answers,
    said,
  };
});

/** A job whose name has a word of what the user says waited first; then the plate's card came up. */
const TRAPS = [
  ["测试过了，合吧", "测试用品清单"],
  ["本地合吧", "本地特产说明"],
  ["文档就这样，合吧", "文档目录"],
  ["这说明没问题，合吧", "使用说明"],
  ["勺子那个合吧", "勺子照片"],
] as const;
const trap = Effect.fnUntraced(function* (name: string) {
  const held = yield* setup;
  yield* held.world.act("J1", { type: "close", as: "dropped" });
  const { child } = yield* held.world.delegate(WINDOW, name, { name, result: name });
  yield* Effect.addFinalizer(() => Effect.sync(() => turnOver(child)));
  yield* held.asks(child, name);
  return { ...held, trap: child };
});

describe("the Bot's turn after the user wrote", () => {
  it.effect.each(TRAPS)(
    "says the card that had just come up and what else waited; whichever the Bot picks goes: %s",
    ([words, name]) =>
      Effect.gen(function* () {
        const held = yield* trap(name);
        const { world, plate, trap: child, asks, says, passes, apart, facts, under, sent } = held;
        yield* asks(plate, PLATE);
        yield* says(words);
        // Taken for the other job, it is not refused: its owner gets it with what stood around it.
        assert.isTrue(yield* passes(child, words));
        assert.include(yield* apart(child, words), `用户写这句前刚被问的是 J2 “${PLATE}”`);
        assert.include(yield* apart(child, words), `你记到了 J3 “${name}”`);
        assert.include(yield* under(child), `用户写这句之前，最后一次被问的是：J2 “${PLATE}”`);
        const [item] = yield* held.openOf("J3");
        const { results } = yield* world.apply([
          { op: "answer", job: "J3", item: item!, quote: words },
        ]);
        assert.include(results[0]!, `用户写这句前刚被问的是 J2 “${PLATE}”`);
        assert.deepEqual(sent(), [[`merge ${name}`, words]]);
        // Of the one asked about, it goes with no word on it.
        assert.isTrue(yield* passes(plate, words));
        assert.isNull(yield* apart(plate, words));
        const { results: right } = yield* held.answers("J2", words);
        assert.notInclude(right[0]!, "刚被问的是");
        // The facts the Bot had in its turn.
        const text = (yield* facts())!;
        assert.match(
          text,
          new RegExp(
            `最后一次问用户的是：\\n- J2 “${PLATE}” i\\d+：${PLATE}写好了，要合并到 main 吗？`,
            "u",
          ),
        );
        assert.match(text, new RegExp(`当时也在等用户的：\\n- J3 “${name}” i\\d+：`, "u"));
        assert.include(text, "先看刚问的是哪件，再看名字");
      }),
  );

  it.effect("lists cards that came up together, what was said since, and no code", () =>
    Effect.gen(function* () {
      const { world, spoon, plate, says, facts } = yield* setup;
      yield* world.ask(spoon, "merge spoon", "勺子说明要合并吗？", ["合并", "先不合"]);
      yield* world.ask(plate, "merge plate", "碟子说明要合并吗？", ["合并", "先不合"]);
      yield* says("验证码 583920");
      yield* world.end(WINDOW, "completed", "收到，登录好了。两份说明都写好了。");
      yield* says("我看看");
      yield* minute;
      yield* says("合吧");
      const text = (yield* facts())!;
      const lines = [
        "最后一次问用户的是：",
        "- J1 “勺子说明”",
        "- J2 “碟子说明”",
        "当时没有别的在等用户。",
        "那之后又说过（先后顺序）：",
        "- 用户",
        "：验证码 [hidden]",
        "- Bot",
        "：收到，登录好了。两份说明都写好了。",
        "：我看看",
      ];
      const at = lines.map((line) => text.indexOf(line));
      assert.notInclude(at, -1, text);
      assert.deepEqual(
        at,
        at.toSorted((left, right) => left - right),
        text,
      );
      assert.notInclude(text, "583920");
      assert.notInclude(text, "：合吧");
    }),
  );

  it.effect("keep what was typed for a password out, and say what they leave out", () =>
    Effect.gen(function* () {
      const { world, spoon, says, facts } = yield* setup;
      yield* world.ask(spoon, "login", "服务器密码是什么？", ["我来填", "先不"]);
      yield* says("Hunter-two");
      yield* world.end(WINDOW, "completed", "收到。");
      for (let index = 0; index < 10; index++) yield* says(`第 ${index} 句`);
      const text = (yield* facts())!;
      assert.notInclude(text, "Hunter");
      assert.include(text, "（前面还有 3 条没列）");
      assert.include(text, "：第 8 句");
      assert.notInclude(text, "：第 9 句");
    }),
  );

  it.effect("is of when they wrote, holds after a restart, and is none when nothing waits", () =>
    Effect.gen(function* () {
      const { world, spoon, plate, says, facts } = yield* setup;
      yield* says("怎么样了？");
      assert.isNull(yield* facts());
      yield* world.ask(spoon, "merge spoon", "勺子说明要合并吗？", ["合并", "先不合"]);
      yield* minute;
      yield* says("合吧");
      // A card that comes up while the Bot is still at it is none they had seen.
      yield* minute;
      yield* world.ask(plate, "merge plate", "碟子说明要合并吗？", ["合并", "先不合"]);
      const before = (yield* facts())!;
      assert.include(before, "- J1 “勺子说明”");
      assert.notInclude(before, "碟子");
      yield* world.restart;
      assert.equal(yield* facts(), before);
    }),
  );

  it.effect(
    "say what the turn's last message had before it, when a card came up since the first",
    () =>
      Effect.gen(function* () {
        const { world, spoon, plate, says, facts } = yield* setup;
        yield* world.ask(spoon, "merge spoon", "勺子说明要合并吗？", ["合并", "先不合"]);
        yield* minute;
        yield* says("我看看");
        yield* minute;
        yield* world.ask(plate, "merge plate", "碟子说明要合并吗？", ["合并", "先不合"]);
        yield* minute;
        const window = world.threads.get(WINDOW)!;
        const first = window.messages.findLast(({ role }) => role === "user")!;
        const at = DateTime.makeUnsafe(yield* Clock.currentTimeMillis);
        window.messages.push({ ...first, id: "message:later", text: "合吧", createdAt: at });
        const text = (yield* facts())!;
        assert.include(text, "- J1 “勺子说明”");
        assert.include(text, "- J2 “碟子说明”");
        assert.isBelow(text.indexOf("- J1 “勺子说明”"), text.indexOf("- J2 “碟子说明”"));
      }),
  );
});

describe("the job and card the Bot puts the user's words on", () => {
  it.effect.each(["合吧", "可以", "行"])(
    "go as it says while two wait, with what they had been asked: %s",
    (words) =>
      Effect.gen(function* () {
        const { spoon, plate, asks, says, passes, facts, under, sent, waits, answers } =
          yield* setup;
        yield* asks(spoon, SPOON);
        yield* asks(plate, PLATE);
        yield* says(words);
        assert.isTrue(yield* passes(spoon, words));
        const { results } = yield* answers("J1", words);
        assert.include(results[0]!, `刚被问的是 J2 “${PLATE}”`);
        assert.deepEqual(sent(), [[`merge ${SPOON}`, words]]);
        assert.isTrue(yield* waits("J2"));
        assert.include(yield* under(plate), NONE);
        assert.include((yield* facts())!, `当时也在等用户的：\n- J1 “${SPOON}”`);
      }),
  );

  it.effect("go on every job one message is about", () =>
    Effect.gen(function* () {
      const { world, spoon, plate, asks, says, passes, sent, answers } = yield* setup;
      yield* asks(spoon, SPOON);
      yield* asks(plate, PLATE);
      yield* says("都合");
      for (const child of [spoon, plate]) assert.isTrue(yield* passes(child, "都合"));
      for (const job of ["J1", "J2"]) yield* answers(job, "都合");
      assert.deepEqual(sent(), [
        [`merge ${SPOON}`, "都合"],
        [`merge ${PLATE}`, "都合"],
      ]);
      void world;
    }),
  );

  it.effect("answer the card of the job the Bot names with `item`, and no other", () =>
    Effect.gen(function* () {
      const { world, spoon, asks, says, passes, under, sent, openOf } = yield* setup;
      yield* asks(spoon, SPOON);
      yield* world.ask(spoon, "join", "两段要不要合成一段？", ["合", "不合"]);
      yield* minute;
      yield* says("合吧");
      const [merge, join] = yield* openOf("J1");
      // Passed on, the words wait on the record for the Bot to say which card they answer.
      assert.isTrue(yield* passes(spoon, "合吧"));
      assert.isEmpty(sent());
      const { results } = yield* world.apply([
        { op: "answer", job: "J1", item: merge!, quote: "合吧" },
      ]);
      assert.deepEqual(sent(), [[`merge ${SPOON}`, "合吧"]]);
      assert.include(results[0]!, `你答的是 ${merge}`);
      assert.deepEqual(yield* openOf("J1"), [join!]);
      assert.include(
        yield* under(spoon),
        `用户还没回答，不算同意：${JSON.stringify("两段要不要合成一段？")}`,
      );
    }),
  );

  it.effect("are said before a card came up, and it says so, not that they answered it", () =>
    Effect.gen(function* () {
      const { world, spoon, asks, says, under, answers } = yield* setup;
      yield* says("勺子说明写好就合");
      yield* world.end(WINDOW, "completed", "好。");
      yield* minute;
      yield* asks(spoon, SPOON);
      yield* answers("J1", "勺子说明写好就合");
      const text = yield* under(spoon);
      assert.include(text, "当时还没看到这张卡片");
      assert.notInclude(text, "（回应：");
    }),
  );

  it.effect("may be what they said before the job was opened, with when", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      world.settlesRequests = true;
      const RULE = "以后检查过了都直接合";
      yield* world.says(RULE);
      yield* world.end(WINDOW, "completed", "好，记下了。");
      yield* TestClock.adjust(Duration.days(1));
      yield* world.says("写份勺子说明");
      const { child } = yield* world.delegate(WINDOW, "勺子", { name: SPOON, result: "a" });
      yield* world.end(WINDOW, "completed", "在写。");
      yield* minute;
      yield* world.ask(child, "merge", "检查都过了，要合并到 main 吗？", ["合并", "先不合"]);
      yield* minute;
      const [question] = questionsOf(yield* world.job("J1"));
      const { results } = yield* world.apply([
        { op: "answer", job: "J1", item: `i${question!.id}`, quote: RULE },
      ]);
      assert.include(results[0]!, "J1还没打开");
      const answer = world.sent.find(({ type }) => type === "runtime-request.respond");
      assert.include(JSON.stringify(answer), RULE);
      assert.include(JSON.stringify(answer), "这件任务还没打开");
      assert.include(JSON.stringify(answer), "当时还没看到这张卡片");
    }),
  );

  it.effect("that the Bot put on the wrong job come off it, to go on the right one", () =>
    Effect.gen(function* () {
      const held = yield* trap("测试用品清单");
      const { world, plate, trap: child, asks, says, passes, said } = held;
      yield* asks(plate, PLATE);
      const words = "测试过了，合吧";
      yield* says(words);
      assert.isTrue(yield* passes(child, words));
      const [note] = itemsOf(yield* world.job("J3"), "note");
      const off = {
        op: "note",
        job: "J3",
        item: `i${note!.id}`,
        as: "withdrawn",
        to: "J2",
        text: "用户说的是碟子说明的检查",
      } as const;
      // Only to put them on another job, and only with them on it.
      for (const op of [{ ...off, to: undefined }, { ...off, text: undefined }, off]) {
        yield* Effect.flip(world.apply([op]));
      }
      const before = world.sent.length;
      yield* world.apply([off, { op: "note", job: "J2", quote: words }]);
      assert.deepEqual(yield* said("J3"), []);
      assert.deepEqual(yield* said("J2"), [words]);
      // Its card is not left for the Bot to answer with them either.
      assert.notInclude((yield* world.jobs().consentFor(child))?.next ?? "", words);
      const record = yield* world.jobs().read(["J3"]);
      assert.include(
        record,
        "(withdrawn: put here by mistake, it is of J2: 用户说的是碟子说明的检查)",
      );
      assert.notInclude(yield* held.under(child), `用户本人说：${JSON.stringify(words)}`);
      const told = world.sent
        .slice(before)
        .filter((one) => one.type === "message.dispatch" && one.threadId === child);
      assert.lengthOf(told, 1);
      assert.include(JSON.stringify(told[0]), "fwai Bot 更正");
      // Not twice, and the words they go on with are no longer taken as going on from J3's.
      yield* Effect.flip(world.apply([off]));
      yield* says("等等，先别合");
      assert.deepEqual(yield* said("J3"), []);
      // Never a way to take off what is of that job: only onto another job that has it too.
      yield* world.apply([{ op: "note", job: "J3", quote: "等等，先别合" }]);
      const kept = itemsOf(yield* world.job("J3"), "note").find(
        ({ status, body }) => status === "active" && body.text === "等等，先别合",
      );
      const keep = { ...off, item: `i${kept!.id}` };
      const refused = yield* Effect.flip(world.apply([keep]));
      assert.include(refused.message, "in the same call");
      void passes;
    }),
  );

  it.effect("answered on the wrong job come off it, and its owner is told to ask again", () =>
    Effect.gen(function* () {
      const held = yield* trap("测试用品清单");
      const { world, plate, trap: child, asks, says, under, openOf } = held;
      yield* asks(plate, PLATE);
      const words = "测试过了，合吧";
      yield* says(words);
      const [item] = yield* openOf("J3");
      yield* world.apply([{ op: "answer", job: "J3", item: item!, quote: words }]);
      assert.include(yield* under(child), `用户本人说：${JSON.stringify(words)}`);
      const before = world.sent.length;
      const { results } = yield* world.apply([
        { op: "note", job: "J3", item: item!, as: "withdrawn", to: "J2", text: "说的是碟子说明" },
        { op: "answer", job: "J2", item: (yield* openOf("J2"))[0]!, quote: words },
      ]);
      assert.include(results[0]!, "ask again");
      assert.include(yield* under(child), NONE);
      assert.include(
        yield* world.jobs().read(["J3"]),
        "记错了任务，是 J2 的，已撤下：说的是碟子说明",
      );
      const told = world.sent
        .slice(before)
        .filter((one) => one.type === "message.dispatch" && one.threadId === child);
      assert.include(JSON.stringify(told), "不算用户的回答，也不算同意");
      // Nor does its owner read it later as what the user decided.
      const { newFromUser } = yield* world.jobs().reportSteps(child, []);
      assert.notInclude(JSON.stringify(newFromUser), words);
    }),
  );

  it.effect("written in a thread of a job stay on it, and go on no other job from there", () =>
    Effect.gen(function* () {
      const { world, spoon, plate, asks, says, openOf, said } = yield* setup;
      yield* asks(plate, PLATE);
      const [card] = yield* openOf("J2");
      const refiled = (job: string, item: number, quote: string) =>
        world.apply([
          { op: "note", job, item: `i${item}`, as: "withdrawn", to: "J2", text: "记错了" },
          { op: "answer", job: "J2", item: card!, quote },
        ]);
      const noteOf = Effect.fnUntraced(function* (text: string) {
        return itemsOf(yield* world.job("J1"), "note").find(({ body }) => body.text === text)!;
      });
      yield* world.end(spoon);
      yield* world.says("合吧", spoon);
      yield* asks(spoon, SPOON);
      yield* says("看看勺子那边");
      const whole = yield* Effect.flip(refiled("J1", (yield* noteOf("合吧")).id, "合吧"));
      assert.include(whole.message, "in a thread of J1");
      // Cut short, what was kept of it is not all they said.
      const long = `就合吧。${"很长的话".repeat(2_100)}，不过先别合`;
      yield* world.end(spoon);
      yield* world.says(long, spoon);
      const cut = itemsOf(yield* world.job("J1"), "note").find(({ body }) => body.cut === true)!;
      const clipped = yield* Effect.flip(refiled("J1", cut.id, "就合吧"));
      assert.include(clipped.message, "in a thread of J1");
      // An answer given with them: still not the user's word on J2.
      yield* world.end(spoon);
      const [spoonCard] = yield* openOf("J1");
      yield* world.apply([{ op: "answer", job: "J1", item: spoonCard!, quote: "合吧" }]);
      const answer = yield* Effect.flip(refiled("J1", Number(spoonCard!.slice(1)), "合吧"));
      assert.include(answer.message, "in a thread of J1");
      assert.deepEqual(yield* openOf("J2"), [card]);
      assert.include(yield* said("J1"), "合吧");
    }),
  );

  /** The words go on J3 by mistake; the plate's card had just come up. */
  const onTheTrap = Effect.fnUntraced(function* () {
    const held = yield* trap("测试用品清单");
    yield* held.asks(held.plate, PLATE);
    const words = "测试过了，合吧";
    yield* held.says(words);
    assert.isTrue(yield* held.passes(held.trap, words));
    const [note] = itemsOf(yield* held.world.job("J3"), "note");
    const off = (job: string, item: number, to: string) =>
      ({ op: "note", job, item: `i${item}`, as: "withdrawn", to, text: "说错了任务" }) as const;
    return { ...held, words, note: note!, off };
  });

  it.effect("that the user points out in a later turn come off, though they quote them again", () =>
    Effect.gen(function* () {
      const { world, words, note, off, says, said } = yield* onTheTrap();
      yield* world.end(WINDOW, "completed", "好，我记到测试用品清单上了。");
      yield* says(`不对，刚才那句“${words}”是说碟子说明的`);
      yield* world.apply([off("J3", note.id, "J2"), { op: "note", job: "J2", quote: words }]);
      // Their correction reached J3's owner as heard; the words it is about are off J3.
      assert.notInclude(yield* said("J3"), words);
      const [moved] = itemsOf(yield* world.job("J2"), "note");
      assert.equal(moved!.body.messageId, note.body.messageId);
      assert.equal(moved!.body.text, words);
    }),
  );

  it.effect("come off, and go on the right job, when they are older than fwai reads", () =>
    Effect.gen(function* () {
      const { world, words, note, off, said } = yield* onTheTrap();
      yield* world.end(WINDOW, "completed", "好，我记到测试用品清单上了。");
      const window = world.threads.get(WINDOW)!;
      const { runId } = window.messages.at(-1)!;
      const createdAt = DateTime.makeUnsafe(yield* Clock.currentTimeMillis);
      for (let index = 0; index < USER_MESSAGES_READ; index++) {
        window.messages.push({
          id: `later:${index}`,
          role: "user",
          createdBy: "user",
          createdAt,
          threadId: WINDOW,
          runId,
          text: `第 ${index} 条`,
        });
      }
      yield* world.apply([off("J3", note.id, "J2"), { op: "note", job: "J2", quote: words }]);
      assert.deepEqual(yield* said("J3"), []);
      const [moved] = itemsOf(yield* world.job("J2"), "note");
      assert.equal(moved!.body.messageId, note.body.messageId);
      assert.equal(moved!.body.text, words);
    }),
  );

  it.effect("go back on a job they were taken off before", () =>
    Effect.gen(function* () {
      const { world, words, note, off, said } = yield* onTheTrap();
      yield* world.apply([off("J3", note.id, "J2"), { op: "note", job: "J2", quote: words }]);
      const [there] = itemsOf(yield* world.job("J2"), "note");
      yield* world.apply([off("J2", there!.id, "J3"), { op: "note", job: "J3", quote: words }]);
      assert.deepEqual(yield* said("J2"), []);
      assert.deepEqual(yield* said("J3"), [words]);
    }),
  );

  it.effect("are not taken off two jobs at once, each for the other", () =>
    Effect.gen(function* () {
      const { world, spoon, plate, asks, says, openOf, answers } = yield* setup;
      yield* asks(spoon, SPOON);
      yield* asks(plate, PLATE);
      yield* says("都合");
      const [one] = yield* openOf("J1");
      const [two] = yield* openOf("J2");
      for (const job of ["J1", "J2"]) yield* answers(job, "都合");
      const refused = yield* Effect.flip(
        world.apply([
          { op: "note", job: "J1", item: one!, as: "withdrawn", to: "J2", text: "不是这件" },
          { op: "note", job: "J2", item: two!, as: "withdrawn", to: "J1", text: "不是这件" },
        ]),
      );
      assert.include(refused.message, "in the same call");
    }),
  );

  it.effect("quoted from long ago go on record once, the latest time they were said", () =>
    Effect.gen(function* () {
      const { world, spoon, says, passes, said } = yield* setup;
      for (const _ of [1, 2]) {
        yield* says("先别合，等我看完再说");
        yield* world.end(WINDOW, "completed", "好。");
      }
      yield* says("怎么样了？");
      assert.isTrue(yield* passes(spoon, "先别合，等我看完再说"));
      assert.deepEqual(yield* said("J1"), ["先别合，等我看完再说"]);
    }),
  );
});

describe("words still refused", () => {
  it.effect("that the user did not write, or only a part of what ends a job", () =>
    Effect.gen(function* () {
      const { world, spoon, asks, says, passes } = yield* setup;
      yield* asks(spoon, SPOON);
      yield* says("可以合，但是先别急");
      assert.isFalse(yield* passes(spoon, "用户同意合并"));
      for (const quote of ["用户同意合并", "可以合并"]) {
        const refused = yield* Effect.flip(world.apply([{ op: "note", job: "J1", quote }]));
        assert.include(refused.message, "exact words");
      }
      const refused = yield* Effect.flip(
        world.apply([{ op: "close", job: "J1", as: "dropped", quote: "先别急", why: "x" }]),
      );
      assert.include(refused.message, "only a part");
    }),
  );

  it.effect("for a permission: it waits for its card, and no answer in words is there", () =>
    Effect.gen(function* () {
      const { world, plate, says, facts } = yield* setup;
      const entry = world.threads.get(plate)!;
      entry.requests.push({
        id: "command",
        kind: "command",
        status: "pending",
        createdAt: DateTime.makeUnsafe(yield* Clock.currentTimeMillis),
        nodeId: "command",
      });
      yield* says("可以");
      assert.include((yield* facts()) ?? "", "权限请求（只能点它的卡片，不能用话代答）");
      const refused = yield* Effect.flip(world.apply([{ op: "answer", job: "J2", quote: "可以" }]));
      assert.include(refused.message, "Name the question");
    }),
  );
});

describe("words that name a job in full", () => {
  it("find it by number, name, or a name of its own that is no other's", () => {
    const job = (id: number, name: string, aliases: ReadonlyArray<string> = []) =>
      ({ job: { id, unfiled: false, body: { name, aliases } } }) as unknown as JobDetail;
    const jobs = [
      job(1, "网页弹窗", ["popup queue", "弹框"]),
      job(2, "手机弹窗", ["popup queue", "木梳说明", "手机那个"]),
      job(3, "木梳说明"),
      job(4, "Checkout"),
      job(5, "Checkout page"),
      job(6, "周报"),
      job(7, "周报"),
    ];
    const named = (text: string) => [...jobsNamedIn(jobs, text)].toSorted();
    assert.deepEqual(named("网页弹窗可以合了，J2 先不合"), [1, 2]);
    assert.deepEqual(named("弹框那个，行"), [1]);
    assert.deepEqual(named("popup queue 合吧"), []);
    assert.deepEqual(named("木梳说明合吧"), [3]);
    assert.deepEqual(named("the checkout page can go"), [5]);
    assert.deepEqual(named("both checkouts"), []);
    assert.deepEqual(named("周报合吧"), []);
    assert.deepEqual(named("网页那个合吧"), []);
  });
});

describe("a card of an owner or an agent below", () => {
  type World = Effect.Success<typeof setup>;
  /** `t3_pending_request` for a question of that thread, by the Bot or another agent. */
  const calls = (
    { world }: World,
    threadId: ThreadId,
    requestId: string,
    more: object,
    caller: ThreadId = WINDOW,
  ) =>
    Effect.gen(function* () {
      const off = jobsGoLive();
      const { refusal } = yield* checkUserWords(
        "t3_pending_request",
        { threadId, requestId, ...more },
        { thread: { threadId: caller } } as never,
        { jobs: world.jobs(), currentWindow: Effect.succeed(WINDOW) },
      );
      off();
      return refusal ?? null;
    });
  const picks = (
    world: World,
    threadId: ThreadId,
    requestId: string,
    answer: string,
    caller?: ThreadId,
  ) => calls(world, threadId, requestId, { action: "respond", answers: { q: answer } }, caller);

  /** The owner's question, marked as needing the user's yes to `action`. */
  const marked = (
    { world }: World,
    owner: ThreadId,
    id: string,
    question: string,
    action: "merge" | "push" | "send" = "merge",
  ) =>
    Effect.gen(function* () {
      yield* world.jobs().reportSteps(owner, [], { option: "可以", action, for: SPOON });
      yield* world.ask(owner, id, question, ["可以", "先不"]);
      yield* minute;
      const job = questionsOf(yield* world.job("J1")).some(({ body }) => body.requestId === id)
        ? "J1"
        : "J2";
      const item = questionsOf(yield* world.job(job)).find(({ body }) => body.requestId === id)!;
      return { job, item: `i${item.id}` } as const;
    });
  /** A card for the merge, what the user says to it, and the owner's second card, marked. */
  const askedTwice = (words: string) =>
    Effect.gen(function* () {
      const held = yield* setup;
      const { spoon, asks, says, passes, answers } = held;
      yield* asks(spoon, SPOON);
      yield* says(words);
      yield* passes(spoon, words);
      yield* answers("J1", words);
      yield* minute;
      const again = yield* marked(held, spoon, "again", "请你本人确认：要合进本地 main 吗？");
      return { ...held, again };
    });

  it.effect.each([
    "行",
    "合吧",
    "赶紧合，不用等了",
    "LGTM",
    "勺子说明以后都直接合",
    "小李看过了，说可以合了",
    "老板说可以",
    "小李说可以合了，你觉得呢？",
    "小李说可以合了，等测试过了再说",
    "可以合，算了，先放着",
    "先不合",
  ])("that is marked takes their words, whatever they say, and no answer without: %s", (words) =>
    Effect.gen(function* () {
      const held = yield* askedTwice(words);
      const { world, spoon, sent, under, again } = held;
      assert.deepEqual(sent(), [[`merge ${SPOON}`, words]]);
      for (const answer of ["可以", "用户说可以合了"]) {
        assert.include((yield* picks(held, spoon, "again", answer)) ?? "", "job: answer");
      }
      for (const op of [{ text: "可以" }, { as: "withdrawn" }] as const) {
        const refused = yield* Effect.flip(world.apply([{ op: "answer", ...again, ...op }]));
        assert.include(refused.message, "Only the user", JSON.stringify(op));
      }
      assert.isNotNull(yield* calls(held, spoon, "again", { action: "dismiss" }));
      // Their own words pass, with what stood around them; what they mean is for the owner.
      yield* world.apply([{ op: "answer", ...again, quote: words }]);
      assert.deepEqual(sent().at(-1), ["again", words]);
      const last = world.sent.findLast(({ type }) => type === "runtime-request.respond");
      assert.include(JSON.stringify(last), "下面不是用户说的话，是上下文");
      assert.include(yield* under(spoon), JSON.stringify(words));
      turnOver(spoon);
    }),
  );

  it.effect("that is marked takes a yes said before, after words of something else", () =>
    Effect.gen(function* () {
      const held = yield* setup;
      const { world, spoon, says, passes, sent } = held;
      yield* says("勺子说明可以合了");
      yield* passes(spoon, "勺子说明可以合了");
      yield* says("勺子说明标题不要加粗");
      yield* passes(spoon, "勺子说明标题不要加粗");
      const asked = yield* marked(held, spoon, "merge", "勺子说明改好了，要合进 main 吗？");
      yield* world.apply([{ op: "answer", ...asked, quote: "勺子说明可以合了" }]);
      assert.deepEqual(sent().at(-1), ["merge", "勺子说明可以合了"]);
    }),
  );

  it.effect("that is marked for a push or a send takes their words of it, never a pick", () =>
    Effect.gen(function* () {
      const held = yield* setup;
      const { world, spoon, says, passes, sent } = held;
      yield* marked(held, spoon, "send", "勺子说明这样发出去吗？", "send");
      assert.include((yield* picks(held, spoon, "send", "可以")) ?? "", "job: answer");
      // Passed on, their words answer it.
      yield* says("老板说勺子说明可以发给客户了");
      yield* passes(spoon, "老板说勺子说明可以发给客户了");
      yield* held.answers("J1", "老板说勺子说明可以发给客户了");
      assert.deepEqual(sent().at(-1), ["send", "老板说勺子说明可以发给客户了"]);
      // Whether a yes to one act is one to another is read from the words, not told here.
      const push = yield* marked(held, spoon, "push", "勺子说明要推送吗？", "push");
      yield* world.apply([{ op: "answer", ...push, quote: "老板说勺子说明可以发给客户了" }]);
    }),
  );

  it.effect.each([
    "合并单元格用哪种样式？",
    "发布日期写哪天？",
    "碟子说明写好了，合不合？",
    "把它推上去？",
    "Ready to merge?",
  ])("that is not marked is the Bot's to answer, whatever it asks: %s", (question) =>
    Effect.gen(function* () {
      const held = yield* setup;
      const { world, spoon } = held;
      yield* world.ask(spoon, "one", question, ["可以", "先不"]);
      yield* world.ask(spoon, "two", question, ["可以", "先不"]);
      yield* minute;
      assert.isNull(yield* picks(held, spoon, "one", "可以"));
      const two = questionsOf(yield* world.job("J1")).find(({ body }) => body.requestId === "two")!;
      yield* world.apply([{ op: "answer", job: "J1", item: `i${two.id}`, text: "可以" }]);
    }),
  );

  it.effect("stays the user's when only the Bot spoke of it, and is the Bot's to place", () =>
    Effect.gen(function* () {
      const held = yield* setup;
      const { world, spoon, plate, asks, says, passes } = held;
      yield* asks(plate, PLATE);
      const asked = yield* marked(held, spoon, "merge", `${SPOON}写好了，要合并到 main 吗？`);
      yield* says("小李说碟子说明可以合了");
      assert.isTrue(yield* passes(plate, "小李说碟子说明可以合了"));
      assert.isFalse(yield* passes(spoon, "小李说勺子说明也可以合了"));
      assert.isNotNull(yield* picks(held, spoon, "merge", "可以"));
      // What the user said of the plate, the Bot may still read as of this job: it goes.
      yield* world.apply([{ op: "answer", ...asked, quote: "小李说碟子说明可以合了" }]);
    }),
  );

  it.effect("is the user's when marked, from whichever agent the answer comes", () =>
    Effect.gen(function* () {
      const held = yield* setup;
      const { world, spoon } = held;
      const { child: helper } = yield* world.delegate(spoon, "图");
      const deep = "thread-deep" as ThreadId;
      yield* world.startRun(deep, { text: "go", createdBy: "agent" });
      Object.assign(world.threads.get(deep)!, { parent: helper });
      const askers = [spoon, helper, deep];
      // Ordinary ones at every depth are the Bot's, whatever the answer says.
      for (const [index, asker] of askers.entries()) {
        yield* world.ask(asker, `look${index}`, "图用哪种颜色？", ["蓝", "红"]);
        for (const caller of [WINDOW, spoon, helper]) {
          assert.isNull(yield* picks(held, asker, `look${index}`, "蓝", caller));
        }
        assert.isNull(yield* picks(held, asker, `look${index}`, "蓝，然后直接推送到远端"));
      }
      yield* marked(held, spoon, "merge", "图画好了，要推送到远端吗？", "push");
      for (const caller of [WINDOW, spoon, helper]) {
        assert.isNotNull(yield* picks(held, spoon, "merge", "可以", caller));
      }
      // One may take back what it asked itself.
      assert.isNull(yield* calls(held, spoon, "merge", { action: "dismiss" }, spoon));
    }),
  );
});

describe("words that take back what they just agreed to", () => {
  const restarts = (world: Effect.Success<typeof makeJobWorld>, owner: ThreadId) =>
    world.sent.flatMap((command) =>
      command.type === "message.dispatch" && command.threadId === owner
        ? [{ mode: command.dispatchMode.type, text: command.text }]
        : [],
    );

  it.effect("reach the owner before its next action, and do not stop it", () =>
    Effect.gen(function* () {
      yield* Effect.acquireRelease(Effect.sync(jobsGoLive), (off) => Effect.sync(off));
      const { world, spoon, plate, asks, says, passes, under, answers } = yield* setup;
      turnOver(spoon);
      yield* asks(spoon, SPOON);
      yield* says("合吧");
      yield* passes(spoon, "合吧");
      yield* answers("J1", "合吧");
      yield* says("等等，先别合");
      const [told, ...more] = restarts(world, spoon);
      assert.isEmpty(more);
      assert.equal(told!.mode, "steer_active");
      assert.include(told!.text, "反悔了、要等，就不要做");
      assert.isFalse(world.sent.some(({ type }) => type === "thread.stop"));
      const { messages } = world.threads.get(spoon)!;
      const messageIs = (status: string) =>
        handleJobEvent(world.jobs(), {
          type: "turn-item.updated",
          threadId: spoon,
          payload: { type: "user_message", messageId: messages.at(-1)!.id, status },
        } as never);
      // Stored as completed, then in line at the provider: the agent has not read it yet.
      for (const status of ["completed", "pending"]) {
        yield* messageIs(status);
        assert.isNull(checkUnread(spoon, "Read"));
        assert.include(checkUnread(spoon, "Bash") ?? "", "等等，先别合");
      }
      assert.isNull(checkUnread(plate, "Bash"));
      yield* messageIs("completed");
      assert.isNull(checkUnread(spoon, "Bash"));
      assert.isBelow(told!.text.indexOf('说："合吧"'), told!.text.indexOf('说："等等，先别合"'));
      assert.isEmpty(restarts(world, plate));
      assert.include(yield* under(plate), NONE);
      // The Bot need not; passed on, it is what they said to this job.
      assert.isTrue(yield* passes(spoon, "等等，先别合"));
      // What names another job the owner reads all the same, and judges.
      yield* says("碟子那个先放着");
      assert.lengthOf(restarts(world, spoon), 2);
      assert.match(yield* under(spoon), /又说："碟子那个先放着"（不一定是说你这件/u);
    }),
  );

  /** The spoon's owner has the yes, and the Bot has answered and is done. */
  const agreed = Effect.gen(function* () {
    yield* Effect.acquireRelease(Effect.sync(jobsGoLive), (off) => Effect.sync(off));
    const held = yield* setup;
    const { world, spoon, asks, says, passes, answers } = held;
    turnOver(spoon);
    yield* asks(spoon, SPOON);
    yield* says("行");
    assert.isTrue(yield* passes(spoon, "行"));
    yield* answers("J1", "行");
    yield* world.end(WINDOW, "completed", "好，勺子说明合进主分支。");
    assert.isNull(checkUnread(spoon, "Bash"));
    yield* minute;
    return held;
  });
  /** The server's event for a message a thread got. */
  const wrote = (
    world: Effect.Success<typeof makeJobWorld>,
    threadId: ThreadId,
    id: string,
    text: string,
    more: Record<string, unknown> = {},
  ) =>
    Effect.gen(function* () {
      const createdAt = DateTime.makeUnsafe(yield* Clock.currentTimeMillis);
      yield* handleJobEvent(world.jobs(), {
        type: "message.updated",
        threadId,
        payload: {
          role: "user",
          createdBy: "user",
          threadId,
          id,
          text,
          createdAt,
          runId: null,
          ...more,
        },
      } as never);
    });

  it.effect.each(["等等，先别合", "谢谢", "灯泡文案发我看看"])(
    "are read before the next action after the Bot is done too, whatever they are: %s",
    (words) =>
      Effect.gen(function* () {
        const { world, spoon, plate, says, under } = yield* agreed;
        yield* says(words);
        // The server tells of it once more when its turn starts.
        const { id, runId } = world.threads.get(WINDOW)!.messages.at(-1)!;
        yield* wrote(world, WINDOW, String(id), words, { runId });
        assert.include(checkUnread(spoon, "Bash") ?? "", words);
        const [told, ...more] = restarts(world, spoon);
        assert.isEmpty(more);
        assert.equal(told!.mode, "steer_active");
        assert.include(told!.text, `又说：${JSON.stringify(words)}`);
        assert.include(told!.text, "不要说成赶在用户说之前就做完了");
        assert.isFalse(world.sent.some(({ type }) => type === "thread.stop"));
        // Nobody else hears it; what it means is for the owner to read.
        assert.isNull(checkUnread(plate, "Bash"));
        assert.isEmpty(restarts(world, plate));
        assert.include(yield* under(spoon), "不一定是说你这件，由你判断；叫停、要等就先停");
        assert.include((yield* world.jobs().consentFor(spoon))!.next ?? "", "按实际先后");
        // Never held for good.
        for (let index = 0; index < 4; index++) checkUnread(spoon, "Bash");
        assert.isNull(checkUnread(spoon, "Bash"));
      }),
  );

  it.effect("are all held, though a thanks follows at once", () =>
    Effect.gen(function* () {
      const { spoon, says } = yield* agreed;
      yield* says("等等，先别合");
      yield* says("谢谢");
      assert.include(checkUnread(spoon, "Bash") ?? "", '"等等，先别合"，"谢谢"');
    }),
  );

  it.effect("also from a thread of the job or a card of another, and never as a secret", () =>
    Effect.gen(function* () {
      const { world, spoon, plate } = yield* agreed;
      yield* world.says("等等，先别合", plate);
      assert.include(checkUnread(spoon, "Bash") ?? "", "先别合");
      turnOver(spoon);
      yield* wrote(world, plate, "async-answer:r1", "用哪张图？\n先别合勺子那份");
      assert.include(checkUnread(spoon, "Bash") ?? "", "先别合勺子那份");
      turnOver(spoon);
      // A task of an agent below, that no job has on record.
      const { child: below } = yield* world.delegate(plate, "图");
      const deep = "thread-deep" as ThreadId;
      yield* world.startRun(deep, { text: "go", createdBy: "agent" });
      Object.assign(world.threads.get(deep)!, { parent: below });
      yield* wrote(world, deep, "async-answer:r2", "用哪张图？\n等一下再合");
      assert.include(checkUnread(spoon, "Bash") ?? "", "等一下再合");
      turnOver(spoon);
      const before = restarts(world, spoon).length;
      // A conversation of the user's own is not the jobs' to hear.
      const own = "thread-own" as ThreadId;
      yield* world.startRun(own, { text: "go", createdBy: "agent" });
      yield* wrote(world, own, "async-answer:r3", "合不合？\n先别合");
      yield* wrote(world, plate, "async-answer:r4", "服务器密码是什么？\nHunter-two");
      yield* world.says("验证码 583920", plate);
      assert.isNotNull(checkUnread(spoon, "Bash"));
      turnOver(spoon);
      yield* wrote(world, plate, "async-answer:r5", "验证码是多少？\n583920");
      assert.isNull(checkUnread(spoon, "Bash"));
      const sent = restarts(world, spoon).slice(before);
      assert.lengthOf(sent, 1);
      for (const secret of ["Hunter", "583920"]) {
        assert.notInclude(JSON.stringify(sent), secret);
        assert.notInclude(JSON.stringify(yield* world.job("J1")), secret);
      }
    }),
  );

  it.effect("written to the owner itself hold it once, without a second message", () =>
    Effect.gen(function* () {
      const { world, spoon } = yield* agreed;
      const { runs } = world.threads.get(spoon)!;
      const { id: runId } = runs.find(({ status }) => status === "running")!;
      yield* wrote(world, spoon, "own-1", "等等，先别合", { runId });
      assert.include(checkUnread(spoon, "Bash") ?? "", "先别合");
      assert.isEmpty(restarts(world, spoon));
      for (const status of ["completed", "pending", "completed"]) {
        yield* handleJobEvent(world.jobs(), {
          type: "turn-item.updated",
          threadId: spoon,
          payload: { type: "user_message", messageId: "own-1", status },
        } as never);
      }
      assert.isNull(checkUnread(spoon, "Bash"));
    }),
  );

  it.effect("go nowhere once the owner has ended or the job was put aside, nor before a yes", () =>
    Effect.gen(function* () {
      const { world, spoon, plate, says } = yield* agreed;
      yield* says("等等");
      yield* world.end(spoon, "completed", "合好了。");
      assert.isNull(checkUnread(spoon, "Bash"));
      const sent = restarts(world, spoon).length;
      // The steered message is a turn of its own only here.
      for (const run of world.threads.get(spoon)!.runs) {
        if (run.status === "running") yield* world.end(spoon, "completed", "知道了。");
      }
      yield* says("谢谢");
      assert.lengthOf(restarts(world, spoon), sent);
      assert.isEmpty(restarts(world, plate));
      const other = yield* agreed;
      yield* other.world.act("J1", { type: "close", as: "parked" });
      yield* other.says("谢谢");
      assert.isNull(checkUnread(other.spoon, "Bash"));
    }),
  );

  it.effect("take nothing from what the Bot then has to do with them", () =>
    Effect.gen(function* () {
      const held = yield* agreed;
      const { world, spoon, asks, says, passes, waits, under } = held;
      yield* world.ask(spoon, "push", "勺子说明要推送吗？", ["推送", "先不推"]);
      yield* says("可以");
      assert.isTrue(yield* passes(spoon, "可以"));
      yield* held.answers("J1", "可以");
      assert.isFalse(yield* waits("J1"));
      const text = yield* under(spoon);
      assert.include(text, '用户本人说："可以"（回应："勺子说明要推送吗？"）');
      assert.notInclude(text, '又说："可以"');
      void asks;
    }),
  );

  it.effect("go along when the Bot passes on only the yes", () =>
    Effect.gen(function* () {
      const { world, spoon, asks, says, given, under, answers } = yield* setup;
      yield* asks(spoon, SPOON);
      yield* says("合吧");
      const { id } = world.threads.get(WINDOW)!.runs.at(-1)!;
      yield* says("等等，先别合");
      yield* world.jobs().passUserWords(spoon, "用户说：“合吧”", id);
      // It goes along for the owner to judge, as all they said meanwhile.
      assert.match(yield* under(spoon), /又说："等等，先别合"（不一定是说你这件/u);
      yield* answers("J1", "合吧");
      const [answer] = given();
      assert.equal(answer!.words, "合吧");
      assert.include(answer!.context, "紧接着又说：\n用户：等等，先别合");
    }),
  );

  it.effect("also after a pick on the card", () =>
    Effect.gen(function* () {
      const { world, spoon, says, under } = yield* setup;
      yield* says("怎么样？");
      yield* world.apply([{ op: "ask", job: "J1", text: "勺子说明可以合吗？" }]);
      const { id } = questionsOf(yield* world.job("J1"))[0]!;
      yield* world.end(
        WINDOW,
        "completed",
        ["```options", `id: i${id}`, "label: 合并", "- 直接合", "- 先看", "```"].join("\n"),
      );
      yield* says("合并：直接合");
      yield* says("等等，先别合");
      assert.lengthOf(restarts(world, spoon), 1);
      assert.match(yield* under(spoon), /又说："等等，先别合"（不一定是说你这件/u);
    }),
  );

  it.effect("are kept for a job that nobody works on yet", () =>
    Effect.gen(function* () {
      const { world, says } = yield* setup;
      yield* says("再记一件：换灯泡");
      yield* world.apply([{ op: "open", name: "换灯泡", result: "换好" }]);
      yield* world.apply([{ op: "note", job: "J3", quote: "再记一件：换灯泡" }]);
      yield* says("等等，先不换");
      const { items } = yield* world.job("J3");
      assert.isTrue(
        items.some(({ kind, body }) => kind === "note" && body.text === "等等，先不换"),
      );
    }),
  );

  it.effect("need no proof once the Bot has answered: the owner stops at anybody's word", () =>
    Effect.gen(function* () {
      const { world, spoon, says, passes, under } = yield* setup;
      yield* says("勺子说明合吧");
      assert.isTrue(yield* passes(spoon, "勺子说明合吧"));
      yield* world.end(WINDOW, "completed", "好，勺子说明这就合。");
      yield* says("等等，先别合");
      assert.isTrue(yield* passes(spoon, "等等，先别合"));
      assert.include(yield* under(spoon), "转告你用户叫停的，不用核对，先停");
      yield* world.apply([{ op: "note", job: "J1", quote: "等等，先别合" }]);
    }),
  );
});

describe("the context under the words", () => {
  it.effect("reaches behind a row of wakes", () =>
    Effect.gen(function* () {
      const { world, spoon, asks, says, passes, given } = yield* setup;
      yield* asks(spoon, SPOON);
      for (let index = 0; index < 20; index++) {
        yield* world.startRun(WINDOW, { text: "a wake", createdBy: "agent" });
        yield* world.end(WINDOW, "completed", index === 19 ? "勺子说明写好了。" : "");
      }
      yield* says("勺子说明合吧");
      yield* passes(spoon, "勺子说明合吧");
      yield* world
        .apply([
          {
            op: "answer",
            job: "J1",
            item: `i${questionsOf(yield* world.job("J1"))[0]!.id}`,
            quote: "勺子说明合吧",
          },
        ])
        .pipe(Effect.ignore);
      assert.include(given()[0]!.context, "Bot：勺子说明写好了。");
      assert.include(given()[0]!.context, "弹出你这件的卡片：");
    }),
  );

  it.effect("has the last messages as written, who wrote them, and no code or password", () =>
    Effect.gen(function* () {
      const held = yield* setup;
      const { world, spoon, plate, asks, says, passes, given } = held;
      yield* world.end(spoon, "completed", "勺子的内部结果");
      yield* says("很早以前的一句");
      yield* world.end(WINDOW, "completed", "好。");
      yield* says("服务器密码是 Hunter-two，验证码 583920");
      yield* world.end(WINDOW, "completed", `收到。${"很长的话。".repeat(200)}要继续吗？`);
      yield* says("583920");
      yield* world.end(WINDOW, "completed", "登录好了。");
      yield* asks(spoon, SPOON);
      yield* world.ask(plate, "secret", "碟子的内部问题？");
      yield* says("勺子说明合吧");
      yield* passes(spoon, "勺子说明合吧");
      yield* held.answers("J1", "勺子说明合吧");
      const { context } = given()[0]!;
      const lines = [
        "这句话之前（原文，先后顺序）：",
        "用户：服务器密码是 [hidden]，验证码 [hidden]",
        "Bot：收到。",
        "用户：[hidden]",
        "Bot：登录好了。",
        "弹出你这件的卡片：勺子说明写好了，要合并到 main 吗？",
        "弹出“碟子说明”的卡片",
        "当时也在等用户的：“碟子说明”",
      ];
      const at = lines.map((line) => context.indexOf(line));
      assert.deepEqual(
        at,
        at.toSorted((left, right) => left - right),
        context,
      );
      assert.notInclude(at, -1);
      assert.match(context, /（截断，中间略去 \d+ 字）……[^\n]*要继续吗？/u);
      for (const kept of ["很早以前", "Hunter", "583920", "内部"]) assert.notInclude(context, kept);
    }),
  );
});

it.effect("a long message in a thread of the job is kept whole, and one kept in part says so", () =>
  Effect.gen(function* () {
    const { world, spoon, under } = yield* setup;
    yield* world.end(spoon);
    const long = `勺子合吧。${"很长的话".repeat(600)}，不过先别合`;
    yield* world.says(long, spoon);
    const record = yield* world.jobs().read(["J1"]);
    // Its "but" at the end is kept, for the owner and for the Bot.
    assert.include(record, JSON.stringify(long));
    assert.include(yield* under(spoon), "，不过先别合");
    assert.notInclude(yield* under(spoon), "只存下了这些");
    yield* world.end(spoon);
    yield* world.says(`勺子合吧。${"很长的话".repeat(2_100)}，不过先别合`, spoon);
    const text = yield* under(spoon);
    assert.notInclude(text, NONE);
    assert.notInclude(text, "agree to nothing");
    assert.include(text, "只存下了这些：读他们在线程里的原话");
    assert.include((yield* world.jobs().reportSteps(spoon, [])).consent, "只存下了这些");
    assert.include(
      yield* world.jobs().read(["J1"]),
      "(cut short: they wrote more than is kept here",
    );
  }),
);

it.effect("a long message in full is shown with what is left out of it, and judged", () =>
  Effect.gen(function* () {
    const { spoon, asks, says, passes, under } = yield* setup;
    yield* asks(spoon, SPOON);
    const words = `勺子说明可以合了。${"理由很长".repeat(600)}就这样`;
    yield* says(words);
    yield* passes(spoon, words);
    const text = yield* under(spoon);
    assert.notInclude(text, NONE);
    assert.match(text, /中间略去 \d+ 字，fwai Bot 用 \S*job_read 能读到全部/u);
    assert.include(text, "就这样");
  }),
);
