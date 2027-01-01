import { assert, describe, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema } from "effect/ai";

import * as JobService from "../../../personalAgent/jobs/JobService.ts";
import { questionsOf } from "../../../personalAgent/jobs/jobModel.ts";
import { jobsGoLive } from "../../../personalAgent/jobs/jobsLive.ts";
import { makeJobWorld, WINDOW } from "../../../personalAgent/jobs/jobWorld.testkit.ts";
import * as PersonalAgentService from "../../../personalAgent/PersonalAgentService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { remoteJobTask } from "./delegation.ts";
import { questionNumbersFor } from "./questionNumbers.ts";
import { checkUserWords, passChecked } from "./userWords.ts";

jobsGoLive();

const from = (threadId: ThreadId, more: object = {}) =>
  ({ thread: { threadId }, ...more }) as unknown as McpInvocationContext.McpInvocationScope;
const NONE = "还没有用户同意，不能合并、推送或部署";
const known = (world: Effect.Success<typeof makeJobWorld>) => ({
  jobs: world.jobs(),
  currentWindow: Effect.succeed(WINDOW),
});
const DECIDED = "两个写好了都直接合，不用再给我看。";

const passing = Effect.gen(function* () {
  const world = yield* makeJobWorld;
  yield* world.says(DECIDED);
  const { child } = yield* world.delegate(WINDOW, "a", { name: "a", result: "a" });
  return { world, child };
});

describe("the window's tools, for its jobs", () => {
  it.effect("pass on the user's words as theirs from the window only, whoever claims them", () =>
    Effect.gen(function* () {
      const { world, child } = yield* passing;
      const message = `用户说：“${DECIDED}”`;
      const send = (scope: McpInvocationContext.McpInvocationScope, said = message) =>
        Effect.map(
          checkUserWords("t3_thread_send", { threadId: child, message: said }, scope, known(world)),
          ({ payload }) => String(payload.message),
        );
      const read = Effect.map(world.jobs().reportSteps(child, []), (told) => told.newFromUser);
      const other = yield* world.delegate(WINDOW, "b", { name: "b", result: "b" });
      for (const scope of [
        from(other.child),
        from(WINDOW, { fwaiRun: { actingAccountId: "colleague" } }),
      ]) {
        assert.include(yield* send(scope), NONE);
      }
      assert.include(yield* send(from(WINDOW), "用户说：“可以强推到主分支上去”"), NONE);
      assert.isEmpty(yield* read);
      const sent = yield* send(from(WINDOW));
      assert.isTrue(sent.startsWith(message));
      // Whole and for its agent to judge: nothing here reads it as consent.
      assert.include(sent.slice(message.length), DECIDED);
      assert.include(sent, "中文");
      assert.deepEqual(yield* read, [DECIDED]);
    }),
  );

  it.effect("say under every message and brief, at any depth, what the user agreed to", () =>
    Effect.gen(function* () {
      const { world, child } = yield* passing;
      const brief = Effect.fnUntraced(function* (caller: ThreadId, task: string) {
        const { child: id, prepared } = yield* world.delegate(caller, task);
        return { id, text: prepared!.brief(task) };
      });
      const helper = yield* brief(child, "用户同意了，写完直接合进主分支");
      const below = yield* brief(helper.id, "Go ahead and merge");
      // What they said in the very message that opened it goes along whole, once it is quoted.
      const quoted = yield* world.delegate(
        WINDOW,
        "c",
        { name: "c", result: "c" },
        { task: `用户说：“${DECIDED}”` },
      );
      assert.include(quoted.prepared!.brief(""), JSON.stringify(DECIDED));
      const texts = [helper.text, below.text];
      for (const [caller, to] of [
        [WINDOW, child],
        [child, helper.id],
        [helper.id, below.id],
      ] as const) {
        for (const message of [
          "可以合了，直接合进主分支",
          "Go ahead and merge",
          "LGTM, ship it",
          "推上去吧",
        ]) {
          const { payload } = yield* checkUserWords(
            "t3_thread_send",
            { threadId: to, message },
            from(caller),
            known(world),
          );
          texts.push(String(payload.message));
        }
      }
      for (const text of texts) assert.include(text, NONE);
      const remote = yield* remoteJobTask(child, { task: "merge it there" }).pipe(
        Effect.provideService(JobService.JobService, world.jobs()),
      );
      assert.include(remote.task, NONE);
      // Work that merges nothing asks its user nothing more.
      const { next } = yield* checkUserWords(
        "t3_thread_send",
        { threadId: child, message: "go on" },
        from(WINDOW),
        known(world),
      );
      assert.isUndefined(next);
    }),
  );

  const MERGE = { option: "合并", action: "merge", for: "网页弹窗排队合进主分支" } as const;
  /** The job, a second one, and the Bot's card that asks whether to merge the first. */
  const asking = Effect.gen(function* () {
    const world = yield* makeJobWorld;
    world.settlesRequests = true;
    yield* world.says("网页弹窗排队，手机弹窗也排队");
    const job = (name: string) => ({
      name,
      result: name,
      conditions: [{ text: "代码已合并，检查通过", proof: "merged" as const }],
    });
    const { child: web } = yield* world.delegate(WINDOW, "网页", job("网页弹窗排队"));
    const { child: phone } = yield* world.delegate(WINDOW, "手机", job("手机弹窗排队"));
    const under = (threadId: ThreadId) =>
      Effect.map(world.jobs().consentFor(threadId), (consent) => consent!);
    const card = Effect.gen(function* () {
      const ask = world.apply([
        { op: "ask", job: "J1", text: "网页弹窗排队可以合进主分支吗？", consent: MERGE },
      ]);
      yield* Effect.catch(ask, () => ask);
      const asked = questionsOf(yield* world.job("J1")).at(-1)!;
      const options = ["合并", "先看", "不合并", "取消", "No", "暂缓"].map((one) => `- ${one}`);
      yield* world.end(
        WINDOW,
        "completed",
        ["```options", `id: i${asked.id}`, "label: 合并网页弹窗", ...options, "```"].join("\n"),
      );
    });
    return { world, web, phone, under, card };
  });

  it.effect.each(["先看", "不合并", "取消", "No", "暂缓"])(
    "take no other pick on the card for consent: %s",
    (answer) =>
      Effect.gen(function* () {
        const { world, web, under, card } = yield* asking;
        yield* card;
        yield* world.says(`合并网页弹窗：${answer}`);
        const { text } = yield* under(web);
        assert.include(text, NONE);
        // What they said goes to the owner as it is.
        assert.include(text, `用户在卡片上选了：${JSON.stringify(answer)}（回应：`);
        assert.notInclude(text, "- merge:");
        assert.include((yield* world.jobs().reportSteps(web, [])).newFromUser.join(), answer);
      }),
  );

  it.effect("take one pick for consent, to that alone and in that job alone", () =>
    Effect.gen(function* () {
      const { world, web, phone, under, card } = yield* asking;
      assert.include((yield* under(web)).next ?? "", "弹卡片");
      yield* world.says("排队那个可以合了");
      // Nobody passed it on.
      assert.include((yield* under(web)).text, NONE);
      yield* card;
      assert.isNull((yield* under(web)).next);
      // The Bot cannot say it for them either.
      const item = `i${questionsOf(yield* world.job("J1")).at(-1)!.id}`;
      yield* Effect.flip(world.apply([{ op: "answer", job: "J1", item, text: "合并" }]));
      yield* world.says("合并网页弹窗：合并");
      const { text, next } = yield* under(web);
      assert.notInclude(text, NONE);
      assert.include(text, `- merge: ${MERGE.for}`);
      assert.include(text, "nothing else");
      assert.notInclude(text, "deploy: ");
      assert.isNull(next);
      assert.include((yield* world.jobs().reportSteps(web, [])).consent, MERGE.for);
      assert.include((yield* under(phone)).text, NONE);
      // Asked again they want to look first: both stand, in order, for the owner to read.
      yield* world.end(WINDOW);
      yield* TestClock.adjust(Duration.minutes(1));
      yield* world.says("再问我一次");
      yield* card;
      yield* TestClock.adjust(Duration.minutes(1));
      yield* world.says("合并网页弹窗：先看");
      const again = (yield* under(web)).text;
      assert.notInclude(again, NONE);
      assert.isBelow(
        again.indexOf(`- merge: ${MERGE.for}`),
        again.indexOf(`用户在卡片上选了：${JSON.stringify("先看")}`),
      );
    }),
  );

  /** The question of the job that waits for their consent now. */
  const waiting = (world: Effect.Success<typeof makeJobWorld>) =>
    Effect.map(world.job("J1"), (job) =>
      questionsOf(job).find(({ status, body }) => status === "open" && body.consent)!,
    );
  /** A call the Bot repeats after it was shown the user's words. */
  const twice = <A, E, R>(call: Effect.Effect<A, E, R>) => Effect.catch(call, () => call);
  const wrote = (words: string) => `用户本人说：${JSON.stringify(words)}`;
  const STAMP = String.raw`\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}`;
  /** What the agent that asked with its question tool was handed as the answer. */
  const handed = (world: Effect.Success<typeof makeJobWorld>, requestId: string) => {
    const sent = world.sent.find(
      (one) =>
        one.type === "runtime-request.respond" &&
        JSON.stringify(one).includes(`"requestId":"${requestId}"`),
    );
    assert.isDefined(sent, requestId);
    return String(Object.values((sent as { answers: object }).answers)[0]);
  };
  const question = (world: Effect.Success<typeof makeJobWorld>, requestId: string) =>
    Effect.map(world.job("J1"), (job) =>
      questionsOf(job).find(({ body }) => body.requestId === requestId)!,
    );

  it.effect("take what the user writes for an answer, whole, and close the card with it", () =>
    Effect.gen(function* () {
      for (const words of ["合吧", "可以", "行", "合并之前先给我看看", "真的要合吗？"]) {
        const { world, web, under, card } = yield* asking;
        yield* card;
        yield* TestClock.adjust(Duration.minutes(1));
        yield* world.says(words);
        const item = `i${(yield* waiting(world)).id}`;
        yield* world.apply([{ op: "answer", job: "J1", item, quote: words }]);
        const { text, next } = yield* under(web);
        // Never as a pick: its owner reads what they wrote and what it answers, and judges.
        assert.notInclude(text, "- merge:");
        assert.notInclude(text, NONE);
        assert.include(text, `${wrote(words)}（回应：${JSON.stringify("合并网页弹窗")}）`);
        assert.isNull(next);
        assert.isUndefined(yield* waiting(world));
        assert.include((yield* world.jobs().reportSteps(web, [])).newFromUser.join(), words);
      }
    }),
  );

  it.effect("leave the card to the Bot when it only passes the words on, and its answer", () =>
    Effect.gen(function* () {
      const { world, web, under } = yield* asking;
      yield* world.jobs().reportSteps(web, [], { ...MERGE, option: "合并 #10" });
      yield* world.ask(web, "merge", "要合并 PR #10 吗？", ["合并 #10", "先看"]);
      yield* TestClock.adjust(Duration.minutes(1));
      yield* world.says("可以");
      const { next } = yield* checkUserWords(
        "t3_thread_send",
        { threadId: web, message: "用户说“可以”。" },
        from(WINDOW, { fwaiRun: { runId: world.threads.get(WINDOW)!.runs.at(-1)!.id } }),
        known(world),
      );
      // On record, but which card it answers is the Bot's to say.
      assert.isFalse(world.sent.some(({ type }) => type === "runtime-request.respond"));
      const item = `i${(yield* question(world, "merge")).id}`;
      assert.include(next ?? "", `op answer with all of it as \`quote\` (${item})`);
      yield* world.apply([{ op: "answer", job: "J1", item, quote: "可以" }]);
      const [sent] = world.sent.filter(({ type }) => type === "runtime-request.respond");
      assert.include(JSON.stringify(sent), `"requestId":"merge"`);
      const [answer] = Object.values((sent as { answers: object }).answers);
      assert.isTrue(String(answer).startsWith("可以\n\n[fwai，下面不是用户说的话"));
      const { text } = yield* under(web);
      assert.include(text, `${wrote("可以")}（回应：${JSON.stringify("要合并 PR #10 吗？")}）`);
      assert.notInclude(text, "- merge:");
    }),
  );

  it.effect("take words they said unasked, for the job the Bot takes them to be of", () =>
    Effect.gen(function* () {
      const { world, web, phone, under } = yield* asking;
      // Both are about a queue: the Bot judges which, or asks.
      yield* world.says("排队那个合了吧");
      yield* world.apply([{ op: "note", job: "J1", quote: "排队那个合了吧" }]);
      assert.include((yield* under(web)).text, wrote("排队那个合了吧"));
      yield* world.says("网页那个合了吧");
      yield* world.apply([{ op: "note", job: "J1", quote: "网页那个合了吧" }]);
      assert.include((yield* under(web)).text, wrote("网页那个合了吧"));
      assert.include((yield* under(phone)).text, NONE);
    }),
  );

  it.effect("show the Bot what the user just wrote before it asks for their yes, once a turn", () =>
    Effect.gen(function* () {
      const { world } = yield* asking;
      const ask = world.apply([{ op: "ask", job: "J1", text: "可以合吗？", consent: MERGE }]);
      yield* world.says("网页弹窗排队可以合了");
      const refused = yield* Effect.flip(ask);
      assert.include(refused.message, JSON.stringify("网页弹窗排队可以合了"));
      assert.include(refused.message, "do not ask");
      yield* ask;
      // A question of theirs says yes to nothing.
      yield* world.says("网页弹窗那个怎么样了？");
      yield* ask;
    }),
  );

  it.effect("take words said before the card came up, and say they had not seen it", () =>
    Effect.gen(function* () {
      const { world, web, under } = yield* asking;
      const words = "网页弹窗排队这个写好以后合并";
      yield* world.says(words);
      yield* TestClock.adjust(Duration.minutes(1));
      yield* twice(
        world.apply([
          { op: "ask", job: "J1", text: "网页弹窗排队要合进主分支吗？", consent: MERGE },
        ]),
      );
      const item = `i${(yield* waiting(world)).id}`;
      yield* world.apply([{ op: "answer", job: "J1", item, quote: words }]);
      const { text } = yield* under(web);
      assert.match(
        text,
        new RegExp(
          `${wrote(words)}（当时还没看到这张卡片，Bot ${STAMP} 拿它来回答："网页弹窗排队要合进主分支吗？"）`,
          "u",
        ),
      );
      assert.notInclude(text, "回应");
      assert.include(yield* world.jobs().read(["J1"]), "before they had this card");
    }),
  );

  it.effect("tell the owner that words it is answered with were said before it asked", () =>
    Effect.gen(function* () {
      const { world, web, under } = yield* asking;
      const words = "网页弹窗排队这个写好以后合并";
      yield* world.says(words);
      yield* world.end(WINDOW);
      yield* TestClock.adjust(Duration.minutes(10));
      yield* world.jobs().reportSteps(web, [], { ...MERGE, option: "合并 #11" });
      yield* world.ask(web, "merge", "要把 PR #11 合并到 main 吗？", ["合并 #11", "先看"]);
      yield* world.ask(web, "color", "网页弹窗用哪种颜色？", ["蓝", "红"]);
      yield* TestClock.adjust(Duration.minutes(1));
      const marked = yield* question(world, "merge");
      yield* world.apply([{ op: "answer", job: "J1", item: `i${marked.id}`, quote: words }]);
      const before = new RegExp(
        `用户 ${STAMP} 说的，当时还没看到这张卡片，是 fwai Bot 拿来回答的`,
        "u",
      );
      // What the owner's question tool returns says so, and what it reads of the job.
      const answer = handed(world, "merge");
      assert.isTrue(answer.startsWith(`${words}\n\n[fwai`));
      assert.match(answer, before);
      const { newFromUser, consent } = yield* world.jobs().reportSteps(web, []);
      assert.match(
        newFromUser.join("\n"),
        new RegExp(
          `要把 PR #11 合并到 main 吗？ → ${words}（用户 ${STAMP} 说的，当时还没看到这张卡片`,
          "u",
        ),
      );
      assert.include(consent, "当时还没看到这张卡片");
      assert.include((yield* under(web)).text, "当时还没看到这张卡片");
      // One not marked is told the same, with when they said it.
      const color = yield* question(world, "color");
      yield* world.apply([{ op: "answer", job: "J1", item: `i${color.id}`, quote: words }]);
      assert.equal(
        (yield* question(world, "color")).body.saidAt,
        marked.body.saidAt ?? (yield* question(world, "merge")).body.saidAt,
      );
      assert.isDefined((yield* question(world, "color")).body.saidAt);
      assert.match(handed(world, "color"), before);
    }),
  );

  it.effect(
    "keep out what the user did not write, cut short, of another job or of an earlier day",
    () =>
      Effect.gen(function* () {
        const { world, web, card, under } = yield* asking;
        yield* world.says("可以，但是先别合，等我看完");
        yield* card;
        yield* TestClock.adjust(Duration.minutes(1));
        yield* world.says("手机弹窗排队可以合了");
        const item = `i${(yield* waiting(world)).id}`;
        const answer = (quote: string) => world.apply([{ op: "answer", job: "J1", item, quote }]);
        // Made up, or put in other words.
        for (const quote of ["可以合并", "用户同意合并网页弹窗"]) {
          const refused = yield* Effect.flip(answer(quote));
          assert.include(refused.message, "exact words");
        }
        assert.include((yield* under(web)).text, NONE);
        yield* world.end(WINDOW, "completed", "那网页弹窗排队可以合吗？");
        yield* world.says("可以合，但是要等我看完");
        // Half of it goes on record as all of it.
        yield* answer("可以合");
        assert.include((yield* under(web)).text, wrote("可以合，但是要等我看完"));
      }),
  );

  it.effect("take a bare yes where the Bot places it while several wait, with the facts", () =>
    Effect.gen(function* () {
      const { world, web, phone, card, under } = yield* asking;
      yield* card;
      yield* TestClock.adjust(Duration.minutes(1));
      yield* world.jobs().reportSteps(phone, [], { ...MERGE, option: "合并手机" });
      yield* world.ask(phone, "phone", "手机弹窗要合并吗？", ["合并手机", "先看"]);
      yield* TestClock.adjust(Duration.minutes(1));
      yield* world.says("可以");
      const facts = (yield* world.jobs().askedFacts(world.threads.get(WINDOW)!.runs.at(-1)!.id))!;
      assert.include(facts, "最后一次问用户的是：\n- J2 “手机弹窗排队”");
      assert.include(facts, "当时也在等用户的：\n- J1 “网页弹窗排队”");
      const item = `i${(yield* waiting(world)).id}`;
      const { results } = yield* world.apply([{ op: "answer", job: "J1", item, quote: "可以" }]);
      assert.include(results[0]!, "用户写这句前刚被问的是 J2 “手机弹窗排队”");
      assert.include((yield* under(web)).text, wrote("可以"));
      assert.include((yield* under(phone)).text, NONE);
    }),
  );

  it.effect(
    "mark for consent only a card that offers it as one pick, in the card's own words",
    () =>
      Effect.gen(function* () {
        const register = Effect.fnUntraced(function* (block: ReadonlyArray<string>) {
          const { world, web, under } = yield* asking;
          yield* twice(
            world.apply([
              { op: "ask", job: "J1", text: "要合并并且部署到线上吗？", consent: MERGE },
            ]),
          );
          const { id } = yield* waiting(world);
          yield* world.end(
            WINDOW,
            "completed",
            ["```options", `id: i${id}`, "label: 看过了吗", ...block, "```"].join("\n"),
          );
          yield* world.says("看过了吗：合并");
          return (yield* under(web)).text;
        });
        const text = yield* register(["- 合并", "- 先看"]);
        assert.include(text, `(card ${JSON.stringify("看过了吗")}`);
        assert.notInclude(text, "部署到线上吗");
        for (const block of [
          ["multiple: true", "- 合并", "- 先看"],
          ["- 合并一下看看", "- 先看"],
        ]) {
          assert.notInclude(yield* register(block), "- merge:");
        }
      }),
  );

  it.effect("take the Bot's card for the owner's question only when it is the same consent", () =>
    Effect.gen(function* () {
      const both = Effect.fnUntraced(function* (number: number) {
        const { world, web, under } = yield* asking;
        yield* world.jobs().reportSteps(web, [], { ...MERGE, option: "合", for: "合并 PR #10" });
        yield* world.ask(web, "merge", "检查都过了，可以合进主分支吗？", ["合", "先看"]);
        const consent = { ...MERGE, option: "合并 (recommended)", for: `合并 PR #${number}` };
        yield* twice(world.apply([{ op: "ask", job: "J1", text: `合并 #${number}？`, consent }]));
        const { id } = questionsOf(yield* world.job("J1")).at(-1)!;
        const block = ["```options", `id: i${id}`, `label: 合并 ${number}`];
        yield* world.end(
          WINDOW,
          "completed",
          [...block, "- 合并 (recommended)", "- 先看", "```"].join("\n"),
        );
        yield* world.says(`合并 ${number}：合并`);
        const open = questionsOf(yield* world.job("J1")).filter(({ status }) => status === "open");
        return { open: open.length, text: (yield* under(web)).text };
      });
      const same = yield* both(10);
      assert.equal(same.open, 0);
      assert.include(same.text, "- merge: 合并 PR #10");
      const other = yield* both(11);
      assert.equal(other.open, 1);
      assert.include(other.text, "- merge: 合并 PR #11");
      assert.notInclude(other.text, "- merge: 合并 PR #10");
    }),
  );

  it.effect("take nobody else's answer in a shared thread for the user's", () =>
    Effect.gen(function* () {
      const { world, web, under } = yield* asking;
      yield* world.jobs().reportSteps(web, [], MERGE);
      yield* world.ask(web, "merge", "检查都过了，合并吗？", ["合并", "先看"]);
      const { requests } = world.threads.get(web)!;
      requests[0] = { ...requests[0], answeredByAccountId: "colleague" };
      yield* world.answer(web, "merge", "合并");
      assert.include((yield* under(web)).text, NONE);
      // A colleague's answer, and then the Bot's, each give way to the user's words, which stand.
      yield* world.ask(web, "color", "网页弹窗用哪种颜色？", ["蓝", "红"]);
      const color = yield* question(world, "color");
      yield* world.apply([{ op: "answer", job: "J1", item: `i${color.id}`, text: "蓝" }]);
      for (const [requestId, words, later] of [
        ["merge", "网页弹窗排队的可以合", "网页弹窗排队的先别合"],
        ["color", "网页弹窗用红的", "网页弹窗还是用蓝的"],
      ] as const) {
        const before = yield* question(world, requestId);
        assert.isTrue(before.body.byOther === true || before.body.byAgent === true);
        yield* TestClock.adjust(Duration.minutes(1));
        yield* world.says(words);
        yield* world.apply([{ op: "answer", job: "J1", item: `i${before.id}`, quote: words }]);
        const { text } = yield* under(web);
        assert.notInclude(text, NONE);
        assert.include(text, wrote(words));
        yield* TestClock.adjust(Duration.minutes(1));
        yield* world.says(later);
        const again = yield* world.apply([
          { op: "answer", job: "J1", item: `i${before.id}`, quote: later },
        ]);
        assert.include(JSON.stringify(again), "is answered already");
        assert.include(yield* world.jobs().read(["J1"]), `→ ${words}`);
      }
      // So does what they picked on another card.
      yield* world.ask(web, "mine", "网页弹窗要合并吗？", [MERGE.option, "先看"]);
      yield* world.answer(web, "mine", MERGE.option);
      yield* world.ask(web, "again", "又改好了，合并吗？", [MERGE.option, "先看"]);
      const index = requests.findIndex(({ id }) => id === "again");
      requests[index] = { ...requests[index]!, answeredByAccountId: "colleague" };
      yield* world.answer(web, "again", "先看");
      const again = yield* question(world, "again");
      assert.isTrue(again.body.byOther);
      yield* world.apply([{ op: "answer", job: "J1", item: `i${again.id}`, quote: MERGE.option }]);
      assert.equal((yield* question(world, "again")).body.answer, MERGE.option);
      assert.include((yield* under(web)).text, "用户在另一张卡片上答了");
      yield* TestClock.adjust(Duration.minutes(1));
      yield* world.says("网页弹窗排队又改了，这次先别合");
      const later = yield* world.apply([
        { op: "answer", job: "J1", item: `i${again.id}`, quote: "这次先别合" },
      ]);
      assert.include(JSON.stringify(later), "is answered already");
    }),
  );

  it.effect("stay listed once the job was done and is taken up again, with when it ended", () =>
    Effect.gen(function* () {
      const { world, web, card, under } = yield* asking;
      yield* card;
      yield* world.says("合并网页弹窗：合并");
      assert.include((yield* under(web)).text, "- merge:");
      yield* TestClock.adjust(Duration.minutes(1));
      yield* world.pullRequest(web, 10, "merged");
      yield* world.end(web);
      yield* world.apply([{ op: "close", job: "J1", as: "done", text: "合了" }]);
      const doneAt = (yield* world.job("J1")).job.closedAt!;
      yield* TestClock.adjust(Duration.minutes(1));
      yield* world.act("J1", { type: "go_on" });
      assert.equal((yield* world.job("J1")).job.judgment, "open");
      assert.deepEqual((yield* world.job("J1")).job.body.reopened, [
        { doneAt, at: doneAt + 60_000 },
      ]);
      const { text } = yield* under(web);
      assert.notInclude(text, NONE);
      const done = text.indexOf("- 任务做完了 [");
      const reopened = text.indexOf("- 任务又被重新打开 [");
      assert.isBelow(text.indexOf("- merge:"), done);
      assert.isBelow(done, reopened);
      assert.notEqual(
        text.slice(done).split("\n")[0]!.split("[")[1],
        text.slice(reopened).split("\n")[0]!.split("[")[1],
      );
      const record = yield* world.jobs().read(["J1"]);
      assert.match(record, new RegExp(`- done ${STAMP}\n- taken up again ${STAMP}`, "u"));
      // The Bot may answer a new card with that pick; whether it covers it is for the Bot to read.
      yield* world.jobs().reportSteps(web, [], MERGE);
      yield* world.ask(web, "again", "又改好了，合并吗？", [MERGE.option, "先看"]);
      const asked = yield* question(world, "again");
      const picked = questionsOf(yield* world.job("J1")).find(
        ({ body }) => body.consent?.for === MERGE.for && body.source !== "request",
      )!;
      yield* world.apply([{ op: "answer", job: "J1", item: `i${asked.id}`, quote: MERGE.option }]);
      yield* pickedEarlier(world, web, "again", picked, "合并网页弹窗");
    }),
  );

  /** A card the Bot answered with what the user picked on another one: all of it, with when. */
  const pickedEarlier = Effect.fnUntraced(function* (
    world: Effect.Success<typeof makeJobWorld>,
    owner: ThreadId,
    requestId: string,
    picked: ReturnType<typeof questionsOf>[number],
    asked: string,
  ) {
    const answered = yield* question(world, requestId);
    assert.equal(answered.status, "answered");
    assert.equal(answered.body.answer, MERGE.option);
    assert.equal(answered.body.saidAt, picked.endedAt);
    assert.isUndefined(answered.body.answeredBy);
    const card = `在卡片 ${JSON.stringify(asked)} 上答了 ${JSON.stringify(MERGE.option)}`;
    const answer = handed(world, requestId);
    assert.isTrue(answer.startsWith(`${MERGE.option}\n\n[fwai`));
    assert.match(answer, new RegExp(`用户 ${STAMP} 在另一张卡片上答的，不是在这张卡片上答的`, "u"));
    assert.include(answer, card);
    const { text } = yield* Effect.map(world.jobs().consentFor(owner), (one) => one!);
    assert.match(
      text,
      new RegExp(
        `用户在另一张卡片上答了："${MERGE.option}"（不是在这张卡片上答的，Bot ${STAMP} 拿它来回答：`,
        "u",
      ),
    );
    assert.include(text, card);
    // On its own card it is no pick of theirs.
    assert.equal(text.split(`- merge: ${MERGE.for}`).length, 2);
    const record = yield* world.jobs().read(["J1"]);
    assert.match(
      record,
      new RegExp(
        `→ ${MERGE.option} \\(their answer ${STAMP} on another card, not on this one: 用户`,
        "u",
      ),
    );
    const { newFromUser } = yield* world.jobs().reportSteps(owner, []);
    assert.match(
      newFromUser.join("\n"),
      new RegExp(` → ${MERGE.option}（用户 ${STAMP} 在另一张卡片上答的，不是在这张卡片上答的`, "u"),
    );
  });

  it.effect("take what the user picked on an owner's card for a later card of the job", () =>
    Effect.gen(function* () {
      const { world, web } = yield* asking;
      yield* world.jobs().reportSteps(web, [], MERGE);
      yield* world.ask(web, "merge", "检查都过了，合并吗？", [MERGE.option, "先看"]);
      yield* world.answer(web, "merge", MERGE.option);
      const picked = yield* question(world, "merge");
      assert.equal(picked.body.source, "request");
      yield* world.end(web);
      yield* TestClock.adjust(Duration.minutes(5));
      yield* world.jobs().reportSteps(web, [], MERGE);
      yield* world.ask(web, "again", "又改好了，合并吗？", [MERGE.option, "先看"]);
      const asked = yield* question(world, "again");
      yield* world.apply([{ op: "answer", job: "J1", item: `i${asked.id}`, quote: MERGE.option }]);
      yield* pickedEarlier(world, web, "again", picked, "检查都过了，合并吗？");
      // What they answer on a card themselves stands: no earlier answer of theirs takes its place.
      yield* world.end(web);
      yield* world.jobs().reportSteps(web, [], MERGE);
      yield* world.ask(web, "third", "再合一次吗？", [MERGE.option, "先看"]);
      yield* world.answer(web, "third", "先看");
      const third = yield* question(world, "third");
      const { line } = yield* Effect.map(
        world.apply([{ op: "answer", job: "J1", item: `i${third.id}`, quote: MERGE.option }]),
        (lines) => ({ line: JSON.stringify(lines) }),
      );
      assert.include(line, "is answered already");
      assert.equal((yield* question(world, "third")).body.answer, "先看");
      assert.isUndefined((yield* question(world, "third")).body.saidAt);
      assert.notInclude(yield* world.jobs().read(["J1"]), "再合一次吗？ → 合并");
    }),
  );

  describe("a yes, with what came of the job since", () => {
    type World = Effect.Success<typeof makeJobWorld>;
    const minute = TestClock.adjust(Duration.minutes(1));
    const TIME = String.raw`\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\]`;
    /** Each of `parts` is in `text`, with a time, in this order. */
    const inOrder = (text: string, parts: ReadonlyArray<string>) => {
      const at = parts.map((part) => {
        const index = text.indexOf(part);
        assert.isAtLeast(index, 0, `${part} in ${text}`);
        assert.match(text.slice(index).split("\n")[0]!, new RegExp(TIME, "u"), part);
        return index;
      });
      assert.deepEqual(
        at,
        at.toSorted((left, right) => left - right),
      );
    };
    /** The owner asks for a yes to merge, and the Bot answers it with what the user said. */
    const botAnswers = Effect.fnUntraced(function* (
      world: World,
      owner: ThreadId,
      id: string,
      quote: string,
    ) {
      yield* world.jobs().reportSteps(owner, [], { option: "可以", action: "merge", for: id });
      yield* world.ask(owner, id, "要合并吗？", ["可以", "先看"]);
      yield* minute;
      const asked = questionsOf(yield* world.job("J1")).find(({ body }) => body.requestId === id)!;
      yield* world.apply([{ op: "answer", job: "J1", item: `i${asked.id}`, quote }]);
    });
    /** Merged, and then the user wants more in the same job, which is noted for it. */
    const more = Effect.fnUntraced(function* (world: World, web: ThreadId) {
      yield* world.jobs().reportSteps(web, [{ key: "合并", text: "合并", status: "done" }]);
      yield* minute;
      yield* world.says(ADDED);
      yield* world.apply([{ op: "note", job: "J1", quote: ADDED }]);
      yield* minute;
      yield* world
        .jobs()
        .reportSteps(web, [{ key: "关闭按钮", text: "关闭按钮", status: "running" }]);
      yield* world.pullRequest(web, 11, "open");
      yield* minute;
    });
    const ADDED = "网页弹窗排队顺便加一个关闭按钮";
    const MERGED = 'PR 已合并："PR 10" https://github.com/shop/web/pull/10';

    it.effect(
      "on a card is shown with when it was given, the merge after it and what was added",
      () =>
        Effect.gen(function* () {
          const { world, web, under, card } = yield* asking;
          yield* world.pullRequest(web, 10, "open");
          yield* minute;
          yield* card;
          yield* world.says("合并网页弹窗：合并");
          yield* minute;
          yield* world.pullRequest(web, 10, "merged");
          yield* more(world, web);
          const order = [
            `- merge: ${MERGE.for}`,
            MERGED,
            '做完一步："合并"',
            wrote(ADDED),
            '开始做一步："关闭按钮"',
          ];
          const { text } = yield* under(web);
          inOrder(text, order);
          assert.include(text, "管不管现在这一次");
          inOrder((yield* world.jobs().reportSteps(web, [])).consent, order);
          inOrder((yield* world.jobs().briefFor(web))!, order);
          // What the Bot reads has the same times.
          const record = yield* world.jobs().read(["J1"]);
          assert.match(record, new RegExp(`→ 合并 \\(${TIME.slice(2, -2)}\\)`, "u"));
          assert.match(record, new RegExp(`PR 10 \\S+ \\(merged ${TIME.slice(2, -2)}\\)`, "u"));
          // Nothing is used up by it: whether the yes covers PR 11 is the Bot's to judge.
          assert.notInclude(text, "用掉");
          assert.notInclude(text, NONE);
          yield* botAnswers(world, web, "merge11", "合并");
          const answer = handed(world, "merge11");
          assert.isTrue(answer.startsWith("合并\n\n[fwai"));
          assert.include(answer, `在卡片 ${JSON.stringify("合并网页弹窗")} 上答了 "合并"`);
          assert.include(yield* world.jobs().read(["J1"]), "→ 合并 (their answer ");
        }),
    );

    it.effect("in words is shown with when it was said and what came after", () =>
      Effect.gen(function* () {
        const { world, web, under, card } = yield* asking;
        yield* world.pullRequest(web, 10, "open");
        yield* minute;
        yield* card;
        yield* minute;
        yield* world.says("可以合了");
        const item = `i${(yield* waiting(world)).id}`;
        yield* world.apply([{ op: "answer", job: "J1", item, quote: "可以合了" }]);
        yield* minute;
        yield* world.pullRequest(web, 10, "merged");
        yield* more(world, web);
        const order = [wrote("可以合了"), MERGED, '做完一步："合并"', wrote(ADDED)];
        inOrder((yield* under(web)).text, order);
        inOrder((yield* world.jobs().reportSteps(web, [])).consent, order);
        assert.match(
          yield* world.jobs().read(["J1"]),
          new RegExp(`→ 可以合了 \\(${TIME.slice(2, -2)}\\)`, "u"),
        );
      }),
    );

    it.effect("without a pull request has the owner's merge step after it, with its time", () =>
      Effect.gen(function* () {
        const { world, web, under, card } = yield* asking;
        yield* card;
        yield* world.says("合并网页弹窗：合并");
        yield* minute;
        yield* world
          .jobs()
          .reportSteps(web, [
            { key: "合并", text: "合进本机 main", status: "done", note: "已合进 main" },
          ]);
        inOrder((yield* under(web)).text, [
          `- merge: ${MERGE.for}`,
          '做完一步："合进本机 main" → "已合进 main"',
        ]);
      }),
    );

    it.effect("is shown from a pull request merged at a time not known, and from old records", () =>
      Effect.gen(function* () {
        const { world, web, under, card } = yield* asking;
        yield* card;
        yield* world.says("合并网页弹窗：合并");
        yield* minute;
        // As an issue tells it: merged, with no time.
        yield* world.pullRequest(web, 10, "open");
        const [link] = world.threads.get(web)!.pullRequests;
        world.threads.get(web)!.pullRequests = [
          { ...link!, snapshot: { ...link!.snapshot!, state: "merged", mergedAt: null } },
        ];
        yield* world.tell("thread.pull-request-synced", web);
        const { text } = yield* under(web);
        assert.include(text, `${MERGED} [合并时间不详]`);
        assert.include(yield* world.jobs().read(["J1"]), "(merged, time unknown)");
        yield* world.restart;
        assert.include((yield* under(web)).text, `${MERGED} [合并时间不详]`);
      }),
    );

    it.effect("has a merge GitHub timed a little before the yes, by its clock", () =>
      Effect.gen(function* () {
        const { world, web, under, card } = yield* asking;
        yield* world.pullRequest(web, 10, "open");
        yield* card;
        yield* world.says("合并网页弹窗：合并");
        // By the second, and by another clock: GitHub's time of it is not after the pick.
        const [link] = world.threads.get(web)!.pullRequests;
        const picked = questionsOf(yield* world.job("J1")).find(({ body }) => body.consent)!;
        world.threads.get(web)!.pullRequests = [
          {
            ...link!,
            snapshot: {
              ...link!.snapshot!,
              state: "merged",
              mergedAt: DateTime.formatIso(DateTime.makeUnsafe(picked.endedAt! - 1_000)),
            },
          },
        ];
        yield* world.tell("thread.pull-request-synced", web);
        const { text } = yield* under(web);
        assert.include(text, MERGED);
        assert.isBelow(text.indexOf(MERGED), text.indexOf(`- merge: ${MERGE.for}`));
      }),
    );

    it.effect("is read by the owner with a merge its record had not heard of yet", () =>
      Effect.gen(function* () {
        const { world, web, card } = yield* asking;
        yield* world.pullRequest(web, 10, "open");
        yield* card;
        yield* world.says("合并网页弹窗：合并");
        yield* minute;
        world.listen(false);
        yield* world.pullRequest(web, 10, "merged");
        inOrder((yield* world.jobs().reportSteps(web, [])).consent, [
          `- merge: ${MERGE.for}`,
          MERGED,
        ]);
      }),
    );

    it.effect("said long ago stays after many words, and what is left out is counted", () =>
      Effect.gen(function* () {
        const { world, web, under } = yield* asking;
        const early = "网页弹窗排队后面做好的都直接合";
        const words = [
          early,
          ...Array.from({ length: 11 }, (_, index) => `网页弹窗排队第 ${index + 1} 条想法`),
        ];
        for (const quote of words) {
          yield* world.says(quote);
          yield* world.apply([{ op: "note", job: "J1", quote }]);
          yield* minute;
        }
        const { text } = yield* under(web);
        // The first they said and the latest, by place alone; where the rest is, is said.
        inOrder(text, [wrote(early), wrote(words[2]!), wrote(words.at(-6)!), wrote(words.at(-1)!)]);
        for (const left of words.slice(3, -6)) assert.notInclude(text, wrote(left));
        assert.match(
          text,
          /用户中间还说过 3 句，没列在这里，fwai Bot 用 \S*job_read 能读到全部。/u,
        );
        assert.include(yield* world.jobs().read(["J1"]), JSON.stringify(words[3]));
      }),
    );
  });

  it.effect("say it under a message with files too, and guard the caller's own question", () =>
    Effect.gen(function* () {
      const { world, web, under } = yield* asking;
      void under;
      const files = yield* checkUserWords(
        "t3_thread_send_attachments",
        { threadId: web, attachments: [{}] },
        from(WINDOW),
        known(world),
      );
      assert.include(String(files.payload.message), NONE);
      yield* world.jobs().reportSteps(web, [], MERGE);
      yield* world.ask(web, "merge", "合并吗？", ["合并", "先看"]);
      const own = yield* checkUserWords(
        "t3_pending_request",
        { action: "respond", requestId: "merge", answers: { q: "合并" } },
        from(web),
        known(world),
      );
      assert.include(own.refusal ?? "", "Only the user");
    }),
  );

  it.effect("leave an owner's question about it to the user, who answers it once", () =>
    Effect.gen(function* () {
      const { world, web, under } = yield* asking;
      const answer = (caller: ThreadId, requestId: string, picked = "合并") =>
        checkUserWords(
          "t3_pending_request",
          { action: "respond", threadId: web, requestId, answers: { q: picked } },
          from(caller),
          known(world),
        );
      // An ordinary one the Bot answers; that is no word of the user's.
      yield* world.ask(web, "look", "弹窗用哪种颜色？", ["蓝", "红"]);
      assert.isUndefined((yield* answer(WINDOW, "look", "蓝")).refusal);
      yield* world.answer(web, "look", "蓝");
      assert.notInclude((yield* under(web)).text, "弹窗用哪种颜色");
      yield* world.jobs().reportSteps(web, [], MERGE);
      yield* world.ask(web, "merge", "检查都过了，合并吗？", ["合并（推荐）", "先看"]);
      for (const caller of [WINDOW, web]) {
        assert.include((yield* answer(caller, "merge")).refusal ?? "", "Only the user");
      }
      yield* world.answer(web, "merge", "合并（推荐）");
      assert.include((yield* under(web)).text, `- merge: ${MERGE.for}`);
      // One that is not marked is the Bot's too, whatever it asks: its words are not read here.
      for (const [id, text] of [
        ["deploy", "顺便部署吗？"],
        ["cells", "合并单元格用哪种样式？"],
        ["date", "发布日期写哪天？"],
      ] as const) {
        yield* world.ask(web, id, text, ["这样", "那样"]);
        assert.isUndefined((yield* answer(WINDOW, id, "这样")).refusal, id);
      }
      const cells = questionsOf(yield* world.job("J1")).find(
        ({ body }) => body.requestId === "date",
      )!;
      yield* world.apply([{ op: "answer", job: "J1", item: `i${cells.id}`, text: "这样" }]);
    }),
  );

  it.effect("say who asks each open question, so the Bot can tell two that ask one thing", () =>
    Effect.gen(function* () {
      const { world, child } = yield* passing;
      const { child: task } = yield* world.delegate(child, "改样式");
      yield* world.ask(task, "color", "按钮用蓝色还是绿色？", ["蓝色", "绿色"]);
      yield* world.ask(child, "size", "按钮做大还是做小？", ["大", "小"]);
      yield* world.apply([{ op: "ask", job: "J1", text: "按钮文字要改吗？" }]);
      const record = yield* world.jobs().read(["J1"]);
      for (const line of [
        "open, asked by a task below its owner (step 改样式): 按钮用蓝色还是绿色？ (蓝色 / 绿色)",
        "open, asked by its owner: 按钮做大还是做小？ (大 / 小)",
        "open, asked by you: 按钮文字要改吗？",
      ]) {
        assert.include(record, line);
      }
    }),
  );

  it.effect("tell the Bot what to do next with what its call returned", () =>
    Effect.gen(function* () {
      const result = yield* passChecked({ payload: {}, next: "ask" }, () =>
        Effect.succeed(
          new McpSchema.CallToolResult({ content: [], structuredContent: { runId: "r" } }),
        ),
      );
      assert.deepEqual(result.structuredContent, { runId: "r", next: "ask" });
      assert.lengthOf(result.content, 1);
    }),
  );

  it.effect("tell the window, and nobody else, the number of a question it reads", () =>
    Effect.gen(function* () {
      const { world, child } = yield* passing;
      yield* world.ask(child, "which", "哪个？");
      const numbers = (caller: ThreadId) =>
        questionNumbersFor(child, "which").pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, from(caller)),
          Effect.provideService(JobService.JobService, world.jobs()),
          Effect.provideService(PersonalAgentService.PersonalAgentService, {
            currentWindow: Effect.succeed(WINDOW),
          } as unknown as PersonalAgentService.PersonalAgentService["Service"]),
        );
      const { blockIds } = yield* numbers(WINDOW);
      assert.lengthOf(blockIds ?? [], 1);
      assert.match(blockIds![0]!, /^i\d+$/u);
      assert.deepEqual(yield* numbers(child), {});
    }),
  );
});
