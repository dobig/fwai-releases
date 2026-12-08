import type {
  ChatConversationSummary,
  ChatMessage,
  ChatMessageAttachment,
  RelayChatSendRequest,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as RelayChat from "./chat.ts";
import * as RelayChatConversations from "./chatConversations.ts";
import * as FwaiChatRelay from "./fwaiChatRelay.ts";
import * as ManagedRelay from "./managedRelay.ts";
import type * as RelaySharedThreads from "./sharedThreads.ts";
import { RelaySharedThreads as RelaySharedThreadsService } from "./sharedThreads.ts";
import * as Connectivity from "../connection/connectivity.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import { chatAttachmentsPreviewText, chatFailureText, chatPreviewText } from "../state/chat.ts";

const T0 = "2026-12-05T10:00:00.000Z";
const IMAGE: ChatMessageAttachment = {
  id: "att-1",
  kind: "image",
  name: "shot.png",
  mimeType: "image/png",
  sizeBytes: 10,
  width: 4,
  height: 3,
};

const summary: ChatConversationSummary = {
  id: "c1",
  kind: "dm",
  title: null,
  seq: 0,
  lastReadSeq: 0,
  unreadCount: 0,
  lastMessage: null,
  muted: false,
  state: "active",
  members: [
    { userId: "usr_me", username: "me", role: "member", state: "active" },
    { userId: "usr_alice", username: "alice", role: "member", state: "active" },
  ],
  canSend: true,
  readonlyReason: null,
  updatedAt: T0,
};

const makeHarness = Effect.gen(function* () {
  const sends: Array<RelayChatSendRequest> = [];
  const uploads: Array<{ readonly name: string; readonly size: number }> = [];
  const linkRequests: Array<ReadonlyArray<string>> = [];
  const client = {
    listChatConversations: () => Effect.succeed({ conversations: [summary] }),
    listChatMessages: () => Effect.succeed({ messages: [], hasMore: false, conversation: summary }),
    uploadChatAttachment: (input: {
      readonly query: { readonly name: string };
      readonly payload: Uint8Array;
    }) =>
      Effect.sync(() => {
        uploads.push({ name: input.query.name, size: input.payload.length });
        return { attachment: IMAGE, expiresAt: T0 };
      }),
    sendChatMessage: (input: { readonly payload: RelayChatSendRequest }) =>
      Effect.sync(() => {
        sends.push(input.payload);
        const message: ChatMessage = {
          conversationId: "c1",
          seq: 1,
          authorKind: "user",
          authorId: "usr_me",
          authorUsername: "me",
          clientMessageId: input.payload.clientMessageId,
          body: input.payload.body,
          mentions: [],
          replyToSeq: null,
          createdAt: T0,
          attachments: [IMAGE],
        };
        return { message, created: true };
      }),
    linkChatAttachments: (input: { readonly payload: { readonly ids: ReadonlyArray<string> } }) =>
      Effect.gen(function* () {
        linkRequests.push(input.payload.ids);
        const now = yield* Clock.currentTimeMillis;
        return {
          links: input.payload.ids
            .filter((id) => id !== "gone")
            .map((id) => ({
              id,
              url: `https://relay.test/v1/chat/files/${id}-${now}`,
              expiresAt: DateTime.formatIso(DateTime.makeUnsafe(now + 10 * 60_000)),
            })),
        };
      }),
  };
  const relay = {
    chatCall: (call: {
      readonly request: {
        readonly call: (client: never, headers: unknown) => Effect.Effect<unknown, never>;
      };
    }) => call.request.call(client as never, { authorization: "DPoP t", dpop: "p" }),
  } as unknown as ManagedRelay.ManagedRelayClient["Service"];
  const preferences = yield* SubscriptionRef.make<RelayChat.RelayChatPreferencesState>({
    ...RelayChat.EMPTY_RELAY_CHAT_PREFERENCES_STATE,
    enabled: true,
    loaded: true,
    ready: true,
    signedIn: true,
  });
  const chatChanges = yield* PubSub.unbounded<RelaySharedThreads.ChatChange>();
  const layer = RelayChatConversations.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ManagedRelay.ManagedRelayClient, relay),
        Layer.succeed(RelaySharedThreadsService, {
          chatChanges,
        } as unknown as RelaySharedThreadsService["Service"]),
        Layer.succeed(RelayChat.RelayChat, {
          preferences,
        } as unknown as RelayChat.RelayChat["Service"]),
        Layer.succeed(
          ClientCapabilities.CloudSession,
          ClientCapabilities.CloudSession.of({
            identity: Effect.succeedSome({ accountId: "usr_me" }),
            clerkToken: Effect.succeed("token"),
          }),
        ),
        Layer.succeed(
          Connectivity.Connectivity,
          Connectivity.Connectivity.of({
            status: Effect.succeed("online"),
            changes: Stream.never,
          }),
        ),
      ),
    ),
  );
  return { layer, sends, uploads, linkRequests };
});

describe("chat attachments", () => {
  it.effect("uploads, then sends the message naming its files", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const chat = yield* RelayChatConversations.RelayChatConversations;
        const uploaded = yield* chat.uploadAttachment("c1", "shot.png", new Uint8Array(10));
        expect(uploaded).toEqual(IMAGE);
        expect(harness.uploads).toEqual([{ name: "shot.png", size: 10 }]);

        yield* chat.send("c1", "", [], [uploaded]);
        expect(harness.sends).toEqual([
          expect.objectContaining({ body: "", attachmentIds: ["att-1"] }),
        ]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("reuses links until shortly before they expire and skips unreadable ones", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const chat = yield* RelayChatConversations.RelayChatConversations;
        const first = yield* chat.attachmentLinks("c1", ["a", "gone"]);
        expect([...first.keys()]).toEqual(["a"]);
        const again = yield* chat.attachmentLinks("c1", ["a"]);
        expect(again.get("a")).toEqual(first.get("a"));
        expect(harness.linkRequests).toEqual([["a", "gone"]]);

        yield* TestClock.adjust("570 seconds");
        const renewed = yield* chat.attachmentLinks("c1", ["a"]);
        expect(renewed.get("a")?.url).not.toBe(first.get("a")?.url);
        expect(harness.linkRequests).toHaveLength(2);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it("names what a message without text carries in the list and says why a file was refused", () => {
    expect(chatAttachmentsPreviewText([{ kind: "image", name: "a.png" }])).toBe("[Image]");
    expect(chatAttachmentsPreviewText([{ kind: "file", name: "notes.md" }])).toBe(
      "[File] notes.md",
    );
    expect(
      chatPreviewText(
        {
          kind: "dm",
          lastMessage: {
            seq: 1,
            authorKind: "user",
            authorId: "usr_alice",
            authorUsername: "alice",
            text: "",
            createdAt: T0,
            attachments: [
              { kind: "image", name: "a.png" },
              { kind: "file", name: "b.pdf" },
            ],
          },
        },
        "usr_me",
      ),
    ).toBe("[2 files]");
    expect(chatFailureText("attachment_type")).toMatch(/cannot be sent/u);
    expect(FwaiChatRelay.uploadAttachment("c1", "a.png", new Uint8Array(1)).timeoutMs).toBe(
      FwaiChatRelay.CHAT_ATTACHMENT_UPLOAD_TIMEOUT_MS,
    );
  });
});
