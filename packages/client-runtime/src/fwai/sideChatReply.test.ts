import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  type EnvironmentId,
  type MessageId,
  type ThreadId,
} from "@t3tools/contracts";
import {
  findAssistantCitationText,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import { describe, expect, it } from "@effect/vitest";

import { sideChatQuoteDraft, sideChatReplyCitation, sideChatReplyTarget } from "./sideChatReply.ts";

const reply = "reply-207" as MessageId;
const request = "chat-bot:d-207" as MessageId;

describe("where a side chat opened from the group lands", () => {
  it("is the answer, quoted only from Side chat", () => {
    expect(sideChatReplyTarget({ replyMessageId: reply }, "sideChat")).toEqual({
      messageId: reply,
      quote: true,
    });
    expect(sideChatReplyTarget({ replyMessageId: reply }, "open")).toEqual({
      messageId: reply,
      quote: false,
    });
  });

  it("is the request when there is no answer, never quoted", () => {
    expect(sideChatReplyTarget({ requestMessageId: request }, "sideChat")).toEqual({
      messageId: request,
      quote: false,
    });
  });

  it("is nowhere for an older server, which names neither message", () => {
    expect(sideChatReplyTarget({}, "sideChat")).toBeNull();
    expect(sideChatReplyTarget(null, "sideChat")).toBeNull();
  });
});

describe("the automatic quote in the side chat's composer", () => {
  const quote = (id: string) => `[Assistant quote](t3-citation://v1/e/t/${id}?text=x) `;

  it("fills an empty draft", () => {
    expect(sideChatQuoteDraft({ draft: "", quote: quote("a"), autoQuote: undefined })).toBe(
      quote("a"),
    );
    expect(sideChatQuoteDraft({ draft: "  \n", quote: quote("a"), autoQuote: quote("b") })).toBe(
      quote("a"),
    );
  });

  it("never touches a draft the user wrote, quoted or not", () => {
    expect(
      sideChatQuoteDraft({ draft: "half a thought", quote: quote("a"), autoQuote: undefined }),
    ).toBeNull();
    expect(
      sideChatQuoteDraft({
        draft: `${quote("b")}my reply`,
        quote: quote("a"),
        autoQuote: quote("b"),
      }),
    ).toBeNull();
  });

  it("replaces an earlier automatic quote left untouched", () => {
    expect(
      sideChatQuoteDraft({ draft: quote("b"), quote: quote("a"), autoQuote: quote("b") }),
    ).toBe(quote("a"));
  });

  it("does not add the same quote again", () => {
    expect(
      sideChatQuoteDraft({ draft: quote("a"), quote: quote("a"), autoQuote: quote("a") }),
    ).toBeNull();
  });
});

describe("the quote of an answer", () => {
  const source = {
    environmentId: "env-1" as EnvironmentId,
    threadId: "chat-bot-topic-t1" as ThreadId,
    messageId: reply,
  };

  it("holds the answer as it reads and still finds it there", () => {
    const text = "\n需要你：#872\n\n- merge after review\n";
    const citation = sideChatReplyCitation({ ...source, text })!;
    expect(citation.text).toBe("需要你：#872\n\n- merge after review");
    expect(findAssistantCitationText(text, citation)).not.toBeNull();
    expect(serializeAssistantCitation(citation)).toContain("t3-citation://v1/");
  });

  it("is cut to a quote's limit, not inside a character, and still finds its source", () => {
    const text = `${"a".repeat(ASSISTANT_CITATION_MAX_TEXT_LENGTH - 1)}😀 and more after`;
    const citation = sideChatReplyCitation({ ...source, text })!;
    expect(citation.text).toHaveLength(ASSISTANT_CITATION_MAX_TEXT_LENGTH - 1);
    expect(findAssistantCitationText(text, citation)).toEqual({
      start: 0,
      end: ASSISTANT_CITATION_MAX_TEXT_LENGTH - 1,
    });
  });

  it("is none for an answer with no text", () => {
    expect(sideChatReplyCitation({ ...source, text: "   " })).toBeNull();
  });
});
