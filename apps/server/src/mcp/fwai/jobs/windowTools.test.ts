import { assert, describe, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts";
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
      conditions: ["代码已合并，检查通过"],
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
      // Asked again they want to look first: the yes from before is over.
      yield* world.end(WINDOW);
      yield* TestClock.adjust(Duration.minutes(1));
      yield* world.says("再问我一次");
      yield* card;
      yield* TestClock.adjust(Duration.minutes(1));
      yield* world.says("合并网页弹窗：先看");
      assert.include((yield* under(web)).text, NONE);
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

  it.effect("close the card when the Bot only passes the words on, and set who asked to work", () =>
    Effect.gen(function* () {
      const { world, web, under } = yield* asking;
      yield* world.jobs().reportSteps(web, [], { ...MERGE, option: "合并 #10" });
      yield* world.ask(web, "merge", "要合并 PR #10 吗？", ["合并 #10", "先看"]);
      yield* TestClock.adjust(Duration.minutes(1));
      yield* world.says("可以");
      yield* checkUserWords(
        "t3_thread_send",
        { threadId: web, message: "用户说“可以”。" },
        from(WINDOW, { fwaiRun: { runId: world.threads.get(WINDOW)!.runs.at(-1)!.id } }),
        known(world),
      );
      const [sent] = world.sent.filter(({ type }) => type === "runtime-request.respond");
      assert.include(JSON.stringify(sent), `"requestId":"merge"`);
      const [answer] = Object.values((sent as { answers: object }).answers);
      assert.isTrue(String(answer).startsWith("可以\n\n[fwai，下面不是用户说的话"));
      const { text } = yield* under(web);
      assert.include(text, `${wrote("可以")}（回应：${JSON.stringify("要合并 PR #10 吗？")}）`);
      assert.notInclude(text, "- merge:");
    }),
  );

  it.effect("take words they said unasked, when they tell the job", () =>
    Effect.gen(function* () {
      const { world, web, phone, under } = yield* asking;
      // Both are about a queue, so this names neither.
      yield* world.says("排队那个合了吧");
      yield* Effect.flip(world.apply([{ op: "note", job: "J1", quote: "排队那个合了吧" }]));
      assert.include((yield* under(web)).text, NONE);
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

  it.effect("take no answer to a question the user never had before them", () =>
    Effect.gen(function* () {
      const { world, web, under } = yield* asking;
      yield* world.says("网页弹窗排队这个写好以后合并");
      yield* twice(
        world.apply([{ op: "ask", job: "J1", text: "要部署到线上吗？", consent: MERGE }]),
      );
      const item = `i${(yield* waiting(world)).id}`;
      const refused = yield* Effect.flip(
        world.apply([{ op: "answer", job: "J1", item, quote: "网页弹窗排队这个写好以后合并" }]),
      );
      assert.include(refused.message, "had not been asked");
      const { text } = yield* under(web);
      assert.notInclude(text, "- merge:");
      assert.notInclude(text, "要部署到线上吗");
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
        // Made up, put in other words, of the other job by name, and said before they were asked.
        for (const quote of ["可以合并", "用户同意合并网页弹窗", "手机弹窗排队可以合了", "可以"]) {
          yield* Effect.flip(answer(quote));
        }
        assert.include((yield* under(web)).text, NONE);
        yield* world.end(WINDOW, "completed", "那网页弹窗排队可以合吗？");
        yield* world.says("可以合，但是要等我看完");
        // Half of it goes on record as all of it.
        yield* answer("可以合");
        assert.include((yield* under(web)).text, wrote("可以合，但是要等我看完"));
      }),
  );

  it.effect("take a bare yes for nothing while several jobs wait for one", () =>
    Effect.gen(function* () {
      const { world, web, phone, card, under } = yield* asking;
      yield* card;
      yield* world.jobs().reportSteps(phone, [], { ...MERGE, option: "合并手机" });
      yield* world.ask(phone, "phone", "手机弹窗要合并吗？", ["合并手机", "先看"]);
      yield* TestClock.adjust(Duration.minutes(1));
      yield* world.says("可以");
      const item = `i${(yield* waiting(world)).id}`;
      yield* Effect.flip(world.apply([{ op: "answer", job: "J1", item, quote: "可以" }]));
      for (const id of [web, phone]) assert.include((yield* under(id)).text, NONE);
      // Asked which one they mean, they say it: that is the answer.
      yield* world.end(WINDOW, "completed", "哪个可以合？");
      yield* world.says("网页弹窗排队的可以");
      yield* world.apply([{ op: "answer", job: "J1", item, quote: "网页弹窗排队的可以" }]);
      assert.include((yield* under(web)).text, wrote("网页弹窗排队的可以"));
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
    }),
  );

  it.effect("are over once the job was done and is taken up again", () =>
    Effect.gen(function* () {
      const { world, web, card, under } = yield* asking;
      yield* card;
      yield* world.says("合并网页弹窗：合并");
      assert.include((yield* under(web)).text, "- merge:");
      yield* TestClock.adjust(Duration.minutes(1));
      yield* world.pullRequest(web, 10, "merged");
      yield* world.end(web);
      yield* world.apply([{ op: "close", job: "J1", as: "done", text: "合了" }]);
      yield* TestClock.adjust(Duration.minutes(1));
      yield* world.act("J1", { type: "go_on" });
      assert.equal((yield* world.job("J1")).job.judgment, "open");
      assert.include((yield* under(web)).text, NONE);
    }),
  );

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
      // So is one that was not marked.
      yield* world.ask(web, "deploy", "顺便部署吗？", ["部署", "不用"]);
      assert.include((yield* answer(WINDOW, "deploy")).refusal ?? "", "Only the user");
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
