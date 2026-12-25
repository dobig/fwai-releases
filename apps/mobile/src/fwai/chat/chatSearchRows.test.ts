import type { ChatMessage } from "@t3tools/contracts";
import { RelayChatConversations } from "@t3tools/client-runtime/state/chat";
import { describe, expect, it } from "vite-plus/test";

import { rowsOf } from "./chatRows";

const message = (seq: number): ChatMessage => ({
  conversationId: "g1",
  seq,
  authorKind: "user",
  authorId: "alice",
  authorUsername: "alice",
  clientMessageId: null,
  body: `m${seq}`,
  mentions: [],
  replyToSeq: null,
  createdAt: "2026-12-05T10:00:00.000Z",
});

describe("rowsOf with a search window", () => {
  it("shows only the window's messages, without sends or AI work", () => {
    const rows = rowsOf(
      {
        ...RelayChatConversations.EMPTY_CHAT_TIMELINE_STATE,
        messages: [message(90), message(91)],
        pending: [
          {
            clientMessageId: "c1",
            body: "hi",
            mentions: [],
            createdAt: "2026-12-05T10:00:00.000Z",
            status: "sending",
            failure: null,
          },
        ],
        around: {
          anchorSeq: 11,
          messages: [message(10), message(11)],
          hasOlder: true,
          loading: false,
        },
      },
      [],
      "me",
    );
    expect(rows.map((row) => (row.kind === "message" ? row.message.seq : row.kind))).toEqual([
      "day",
      10,
      11,
    ]);
  });
});
