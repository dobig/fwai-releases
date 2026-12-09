import type { ChatMessage, ChatMessageAttachment } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import { makeTestChatStoreFactory } from "./fwaiChatStore.ts";
import {
  CONVERSATION,
  makeHarness,
  message,
  service,
  until,
  watch,
} from "./testkit/chatConversations.ts";
import {
  CHAT_ATTACHMENT_LINKS_LOADING,
  chatAttachmentRelayState,
} from "../state/fwaiChatAttachmentLinks.ts";

// fwai: an attachment this device never kept opens from the relay while the relay still has it.

const IMAGE: ChatMessageAttachment = {
  id: "att-1",
  kind: "image",
  name: "shot.png",
  mimeType: "image/png",
  sizeBytes: 3,
};
const withImage: ChatMessage = { ...message(1, "usr_alice", "", null), attachments: [IMAGE] };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("opening a chat attachment not on this device", () => {
  it.effect("fetches it from the relay, keeps it, and reads the kept copy afterwards", () =>
    Effect.gen(function* () {
      const { factory } = makeTestChatStoreFactory();
      const harness = yield* makeHarness({ store: factory });
      yield* Ref.set(harness.messages, [withImage]);
      const fetched = vi.fn(async (_url: string) => new Response(new Uint8Array([1, 2, 3])));
      vi.stubGlobal("fetch", fetched);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(yield* watch(CONVERSATION), (state) => state.loaded);
        // Shown, not opened: nothing is fetched.
        expect(yield* chat.localAttachment(CONVERSATION, 1, IMAGE, { download: false })).toEqual({
          status: "remote",
        });
        expect(fetched).not.toHaveBeenCalled();

        const opened = yield* chat.localAttachment(CONVERSATION, 1, IMAGE, { download: true });
        expect(opened.status).toBe("saved");
        expect(fetched.mock.calls.map((call) => call[0])).toEqual([
          "https://relay.test/v1/chat/files/att-1",
        ]);
        const kept = yield* chat.localAttachment(CONVERSATION, 1, IMAGE, { download: false });
        expect(kept).toMatchObject({ status: "saved", data: new Uint8Array([1, 2, 3]) });
        expect(fetched).toHaveBeenCalledTimes(1);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("says expired once the relay no longer has it, fetching nothing", () =>
    Effect.gen(function* () {
      const { factory } = makeTestChatStoreFactory();
      const harness = yield* makeHarness({ store: factory });
      yield* Ref.set(harness.messages, [withImage]);
      yield* Ref.set(harness.goneAttachments, new Set([IMAGE.id]));
      const fetched = vi.fn(async () => new Response(new Uint8Array([1])));
      vi.stubGlobal("fetch", fetched);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(yield* watch(CONVERSATION), (state) => state.loaded);
        expect(yield* chat.localAttachment(CONVERSATION, 1, IMAGE, { download: true })).toEqual({
          status: "expired",
        });
        expect(fetched).not.toHaveBeenCalled();
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
});

describe("chatAttachmentRelayState", () => {
  const link = { id: "a", url: "https://relay.test/a", expiresAt: "2999-01-01T00:00:00.000Z" };
  it("is gone only when the relay answered without it", () => {
    expect(chatAttachmentRelayState(CHAT_ATTACHMENT_LINKS_LOADING, "a")).toEqual({
      status: "loading",
    });
    const read = { links: new Map([["a", link]]), failed: false };
    expect(chatAttachmentRelayState(read, "a")).toEqual({ status: "linked", link });
    expect(chatAttachmentRelayState(read, "b")).toEqual({ status: "gone" });
    // A request that failed says nothing of the file: it stays openable.
    expect(chatAttachmentRelayState({ links: null, failed: true }, "a")).toEqual({
      status: "unknown",
    });
  });
});
