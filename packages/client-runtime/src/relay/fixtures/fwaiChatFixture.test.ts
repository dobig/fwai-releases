import { describe, expect, it } from "@effect/vitest";
import { chatBotPresetGrant } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as RelayChat from "../chat.ts";
import * as RelayChatConversations from "../chatConversations.ts";
import { type ChatStoreFactory, FwaiChatStore } from "../fwaiChatStore.ts";
import * as FwaiChatLayer from "../fwaiChatLayer.ts";
import * as ManagedRelay from "../managedRelay.ts";
import * as RelaySharedThreads from "../sharedThreads.ts";
import * as Connectivity from "../../connection/connectivity.ts";
import * as ClientCapabilities from "../../platform/capabilities.ts";
import * as ChatFixture from "./fwaiChatFixture.ts";

// The fixture stands in for the relay's chat: anything it reached of the relay, the session or
// the device's chat store would mean a dev build talking to a real account.

const touched: Array<string> = [];
const recording = <A>(name: string) =>
  new Proxy(
    {},
    {
      get: (_, key) => {
        touched.push(`${name}.${String(key)}`);
        return undefined;
      },
    },
  ) as A;

const chatLayer = FwaiChatLayer.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(
        ManagedRelay.ManagedRelayClient,
        recording<ManagedRelay.ManagedRelayClient["Service"]>("relay"),
      ),
      Layer.succeed(
        ClientCapabilities.CloudSession,
        recording<ClientCapabilities.CloudSession["Service"]>("session"),
      ),
      Layer.succeed(
        Connectivity.Connectivity,
        recording<Connectivity.Connectivity["Service"]>("connectivity"),
      ),
      Layer.succeed(
        RelaySharedThreads.RelaySharedThreads,
        recording<RelaySharedThreads.RelaySharedThreads["Service"]>("push"),
      ),
      Layer.succeed(FwaiChatStore, recording<ChatStoreFactory>("store")),
      ChatFixture.layerOverride(),
    ),
  ),
);

const firstOf = <A>(stream: Stream.Stream<A>) =>
  stream.pipe(Stream.runHead, Effect.map(Option.getOrThrow));

describe("chat fixture", () => {
  it.effect("serves its conversations, group AIs and images without the relay", () =>
    Effect.gen(function* () {
      touched.length = 0;
      const chat = yield* RelayChatConversations.RelayChatConversations;
      const preferences = yield* SubscriptionRef.get((yield* RelayChat.RelayChat).preferences);
      expect(preferences).toMatchObject({
        enabled: true,
        signedIn: true,
        accountId: ChatFixture.FIXTURE_SELF_ID,
      });

      const list = yield* SubscriptionRef.get(chat.conversations);
      expect(list.loaded).toBe(true);
      expect(list.conversations.map((summary) => summary.kind).sort()).toEqual([
        "dm",
        "dm",
        "group",
      ]);
      expect(list.conversations.some((summary) => summary.unreadCount > 0)).toBe(true);

      const timeline = yield* firstOf(chat.timeline(ChatFixture.FIXTURE_GROUP_ID));
      const runs = timeline.messages.filter((message) => message.system?.type === "schedule_fired");
      const runsOf = (name: string) =>
        runs.filter((message) => message.system?.scheduleName === name).length;
      expect(runsOf("Daily build report")).toBeGreaterThanOrEqual(4);
      expect(runsOf("Dependency check")).toBeGreaterThanOrEqual(2);
      // A webhook task's long reports, each on a different change, one answered by a person.
      const merged = timeline.messages.filter(
        (message) =>
          message.botRun?.trigger?.kind === "schedule" &&
          message.botRun.trigger.scheduleName === "PR merged",
      );
      expect(merged.length).toBeGreaterThanOrEqual(5);
      expect(new Set(merged.map((message) => message.body.split("\n")[0])).size).toBe(
        merged.length,
      );
      for (const report of merged) expect(report.body.length).toBeGreaterThanOrEqual(1500);
      expect(
        merged.filter((report) =>
          timeline.messages.some(
            (message) => message.authorKind === "user" && message.replyToSeq === report.seq,
          ),
        ),
      ).toHaveLength(1);
      // Runs their AI marked handled: some of a task's, and every one of another's.
      expect(merged.filter((report) => report.botResolved !== undefined)).toHaveLength(3);
      const labeled = timeline.messages.filter(
        (message) =>
          message.botRun?.trigger?.kind === "schedule" &&
          message.botRun.trigger.scheduleName === "Issue labeled",
      );
      expect(labeled.length).toBeGreaterThanOrEqual(2);
      expect(labeled.every((report) => report.botResolved !== undefined)).toBe(true);
      const firstReply = timeline.messages.find((message) => message.replyToSeq === runs[0]!.seq);
      expect(
        timeline.messages.some(
          (message) => message.authorKind === "user" && message.replyToSeq === firstReply?.seq,
        ),
      ).toBe(true);
      expect(timeline.messages.some((message) => message.recalled !== undefined)).toBe(true);
      const image = timeline.messages.flatMap((message) => message.attachments ?? [])[0]!;

      const group = yield* firstOf(chat.group(ChatFixture.FIXTURE_GROUP_ID));
      expect(group.bots).toHaveLength(2);
      expect(group.failedDeliveries[0]?.failure?.reason).toBe("model_error");

      const links = yield* chat.attachmentLinks(ChatFixture.FIXTURE_GROUP_ID, [image.id]);
      expect(links.get(image.id)?.url).toMatch(/^data:image\/png;base64,/u);
      const shown = yield* chat.localAttachment(ChatFixture.FIXTURE_GROUP_ID, 1, image, {
        download: true,
      });
      expect(shown.status).toBe("saved");

      expect(touched).toEqual([]);
    }).pipe(Effect.provide(chatLayer)),
  );

  it.effect("sends, replies, recalls and marks read in memory", () =>
    Effect.gen(function* () {
      touched.length = 0;
      const chat = yield* RelayChatConversations.RelayChatConversations;
      const id = ChatFixture.FIXTURE_DM_ID;
      const summaryOf = SubscriptionRef.get(chat.conversations).pipe(
        Effect.map((state) => state.conversations.find((summary) => summary.id === id)!),
      );
      expect((yield* summaryOf).unreadCount).toBeGreaterThan(0);
      yield* chat.markRead(id, (yield* summaryOf).seq);
      expect((yield* summaryOf).unreadCount).toBe(0);

      yield* chat.send(id, "See you at 4.");
      const sent = (yield* firstOf(chat.timeline(id))).messages.at(-1)!;
      expect(sent).toMatchObject({ body: "See you at 4.", authorId: ChatFixture.FIXTURE_SELF_ID });
      yield* chat.send(id, "Bringing coffee.", [], [], sent.seq);
      const reply = (yield* firstOf(chat.timeline(id))).messages.at(-1)!;
      expect(reply.replyToSeq).toBe(sent.seq);
      expect((yield* summaryOf).lastMessage?.text).toBe("Bringing coffee.");

      yield* chat.deleteMessage(id, reply.seq);
      const recalled = (yield* firstOf(chat.timeline(id))).messages.at(-1)!;
      expect(recalled).toMatchObject({ body: "", replyToSeq: null });
      expect(recalled.recalled?.userId).toBe(ChatFixture.FIXTURE_SELF_ID);
      expect((yield* summaryOf).lastMessage?.recalled).toBeDefined();

      expect(touched).toEqual([]);
    }).pipe(Effect.provide(chatLayer)),
  );

  it.effect("stores an AI's grant only with each ★ permission it adds confirmed", () =>
    Effect.gen(function* () {
      const chat = yield* RelayChatConversations.RelayChatConversations;
      const planner = "fixture-bot-planner";
      const grant = chatBotPresetGrant("developer");
      const refused = yield* chat
        .updateBot(ChatFixture.FIXTURE_GROUP_ID, planner, { grant })
        .pipe(Effect.flip);
      expect(JSON.stringify(refused)).toContain("unconfirmed_high_risk");
      const saved = yield* chat.updateBot(ChatFixture.FIXTURE_GROUP_ID, planner, {
        grant,
        confirmHighRisk: ["fwai.pulls.configure", "fwai.pulls.merge"],
      });
      expect(saved.bots.find((bot) => bot.id === planner)?.grant).toMatchObject({
        preset: "developer",
        fwai: grant.fwai,
      });
    }).pipe(Effect.provide(chatLayer)),
  );
});
