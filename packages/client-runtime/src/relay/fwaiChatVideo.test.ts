import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Ref from "effect/Ref";

import { makeTestChatStoreFactory } from "./fwaiChatStore.ts";
import {
  CHAT_ATTACHMENT_UPLOAD_TIMEOUT_MS,
  chatAttachmentUploadTimeoutMs,
} from "./fwaiChatRelay.ts";
import { CONVERSATION, makeHarness, service, until, watch } from "./testkit/chatConversations.ts";
import { chatAttachmentsPreviewText, chatFailureText } from "../state/chat.ts";

// fwai: chat videos play from the relay's links and are never kept by the sender (plan §4.1, §6).

const MINUTE = 60_000;
/** Under the test clock now is the epoch, so a link that expires `minutes` from now. */
const expiringIn = (minutes: number) => DateTime.formatIso(DateTime.makeUnsafe(minutes * MINUTE));

describe("chat videos", () => {
  it("lists a lone video as [Video] and several attachments as files", () => {
    expect(chatAttachmentsPreviewText([{ kind: "file", name: "clip.mov" }])).toBe("[Video]");
    expect(chatAttachmentsPreviewText([{ kind: "file", name: "notes.md" }])).toBe(
      "[File] notes.md",
    );
    expect(
      chatAttachmentsPreviewText([
        { kind: "file", name: "clip.mp4" },
        { kind: "image", name: "shot.png" },
      ]),
    ).toBe("[2 files]");
  });

  it("names videos and their limit when the relay refuses a file", () => {
    expect(chatFailureText("attachment_type")).toBe(
      "This file type cannot be sent. Images, videos (MP4, MOV), PDF, Office documents and text files can.",
    );
    expect(chatFailureText("attachment_too_large")).toBe(
      "This file is too large. Images up to 10 MB, videos up to 50 MB, other files up to 20 MB.",
    );
  });

  it("gives large uploads longer than two minutes", () => {
    expect(chatAttachmentUploadTimeoutMs(1024)).toBe(CHAT_ATTACHMENT_UPLOAD_TIMEOUT_MS);
    expect(chatAttachmentUploadTimeoutMs(20 * 1024 * 1024)).toBe(320_000);
    expect(chatAttachmentUploadTimeoutMs(50 * 1024 * 1024)).toBe(800_000);
  });

  it.effect("keeps the sender's image but not its video", () =>
    Effect.gen(function* () {
      const { factory, accounts } = makeTestChatStoreFactory();
      const harness = yield* makeHarness({ store: factory });
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(yield* watch(CONVERSATION), (state) => state.loaded);
        const video = yield* chat.uploadAttachment(CONVERSATION, "clip.mp4", new Uint8Array(8));
        const image = yield* chat.uploadAttachment(CONVERSATION, "shot.png", new Uint8Array(4));
        expect(video.mimeType).toBe("video/mp4");
        const files = accounts.get("usr_me")!.files;
        expect(files.has(image.id)).toBe(true);
        expect(files.has(video.id)).toBe(false);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("asks again for a link that will not last the player's margin", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const linkCalls = Effect.map(SubscriptionRef.get(harness.calls), (calls) =>
        calls.filter((call) => call.startsWith("links:")),
      );
      yield* Effect.gen(function* () {
        const chat = yield* service;
        // An older relay hands out 10-minute links, videos included.
        yield* Ref.set(harness.linkExpiresAt, expiringIn(10));
        yield* chat.attachmentLinks(CONVERSATION, ["vid"]);
        // Shown in the timeline: the cached link is reused.
        expect((yield* chat.attachmentLinks(CONVERSATION, ["vid"])).get("vid")).toBeDefined();
        expect(yield* linkCalls).toEqual(["links:vid"]);

        // The player wants 30 minutes: 10 left is not enough, so it asks again, and still gets
        // the relay's fresh 10-minute link rather than nothing.
        const opened = yield* chat.attachmentLinks(CONVERSATION, ["vid"], {
          minRemainingMs: 30 * MINUTE,
        });
        expect(yield* linkCalls).toEqual(["links:vid", "links:vid"]);
        expect(opened.get("vid")?.expiresAt).toBe(expiringIn(10));
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("opening a video leaves other messages' cached links alone", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const linkCalls = Effect.map(SubscriptionRef.get(harness.calls), (calls) =>
        calls.filter((call) => call.startsWith("links:")),
      );
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* Ref.set(harness.linkExpiresAt, expiringIn(9));
        yield* chat.attachmentLinks(CONVERSATION, ["img"]);
        yield* Ref.set(harness.linkExpiresAt, expiringIn(60));
        const opened = yield* chat.attachmentLinks(CONVERSATION, ["vid"], {
          minRemainingMs: 30 * MINUTE,
        });
        expect(opened.get("vid")?.expiresAt).toBe(expiringIn(60));
        // The image's link, 9 minutes left, is still cached: no new request for it.
        const shown = yield* chat.attachmentLinks(CONVERSATION, ["img"]);
        expect(shown.get("img")?.expiresAt).toBe(expiringIn(9));
        expect(yield* linkCalls).toEqual(["links:img", "links:vid"]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
  it.effect("drops a cached link once the relay no longer links its video", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* Ref.set(harness.linkExpiresAt, expiringIn(10));
        yield* chat.attachmentLinks(CONVERSATION, ["vid"]);
        // Recalled meanwhile: opening it asks again and gets nothing back.
        yield* Ref.set(harness.goneAttachments, new Set(["vid"]));
        const opened = yield* chat.attachmentLinks(CONVERSATION, ["vid"], {
          minRemainingMs: 30 * MINUTE,
        });
        expect(opened.has("vid")).toBe(false);
        // The tile's next ask must not be answered from the dead 10-minute link.
        expect((yield* chat.attachmentLinks(CONVERSATION, ["vid"])).has("vid")).toBe(false);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
});
