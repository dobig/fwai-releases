import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ChatConversationSummary, ChatMessage } from "./chat.ts";
import {
  CHAT_ATTACHMENT_ACCEPT,
  CHAT_ATTACHMENT_FILE_MAX_BYTES,
  CHAT_ATTACHMENT_UPLOAD_MAX_BYTES,
  CHAT_ATTACHMENT_VIDEO_MAX_BYTES,
  chatAttachmentIsVideo,
  chatAttachmentMaxBytes,
  chatAttachmentNameAllowed,
  chatAttachmentNameIsVideo,
} from "./chatAttachments.ts";

const decodeMessage = Schema.decodeUnknownSync(ChatMessage);
const decodeSummary = Schema.decodeUnknownSync(ChatConversationSummary);

describe("chat videos", () => {
  it("are mp4, m4v and mov, up to 50 MB, and no other video format", () => {
    for (const extension of [".mp4", ".m4v", ".mov"]) {
      expect(CHAT_ATTACHMENT_ACCEPT).toContain(extension);
    }
    for (const extension of [".webm", ".mkv", ".avi"]) {
      expect(CHAT_ATTACHMENT_ACCEPT).not.toContain(extension);
    }
    expect(chatAttachmentNameAllowed("IMG_1234.MOV")).toBe(true);
    expect(chatAttachmentNameAllowed("clip.webm")).toBe(false);
    expect(chatAttachmentMaxBytes("clip.mp4")).toBe(CHAT_ATTACHMENT_VIDEO_MAX_BYTES);
    expect(chatAttachmentMaxBytes("IMG_1234.MOV")).toBe(50 * 1024 * 1024);
    expect(chatAttachmentMaxBytes("report.pdf")).toBe(CHAT_ATTACHMENT_FILE_MAX_BYTES);
    expect(CHAT_ATTACHMENT_UPLOAD_MAX_BYTES).toBe(CHAT_ATTACHMENT_VIDEO_MAX_BYTES);
  });

  it("are told by name in list lines, and by stored type on a message", () => {
    expect(chatAttachmentNameIsVideo("clip.M4V")).toBe(true);
    expect(chatAttachmentNameIsVideo("clip.mp4.txt")).toBe(false);
    expect(chatAttachmentIsVideo({ kind: "file", mimeType: "video/quicktime" })).toBe(true);
    expect(chatAttachmentIsVideo({ kind: "file", mimeType: "application/pdf" })).toBe(false);
    expect(chatAttachmentIsVideo({ kind: "image", mimeType: "video/mp4" })).toBe(false);
  });

  it("decode as files, so clients that only know images and files still read the message", () => {
    const message = decodeMessage({
      conversationId: "c1",
      seq: 3,
      authorKind: "user",
      authorId: "alice",
      authorUsername: "alice",
      clientMessageId: "m1",
      body: "",
      mentions: [],
      replyToSeq: null,
      createdAt: "2026-12-08T00:00:00.000Z",
      attachments: [
        { id: "a1", kind: "file", name: "clip.mp4", mimeType: "video/mp4", sizeBytes: 1024 },
      ],
    });
    expect(chatAttachmentIsVideo(message.attachments![0]!)).toBe(true);
  });
});

describe("chat summary permissions", () => {
  it("drop permission ids this client does not know yet", () => {
    const summary = decodeSummary({
      id: "g1",
      kind: "group",
      title: "Team",
      seq: 0,
      lastReadSeq: 0,
      unreadCount: 0,
      lastMessage: null,
      muted: false,
      state: "active",
      members: [],
      canSend: true,
      readonlyReason: null,
      updatedAt: "2026-12-05T10:00:00.000Z",
      permissions: ["chat.links.manage", "chat.future.thing"],
    });
    expect(summary.permissions).toEqual(["chat.links.manage"]);
  });
});
