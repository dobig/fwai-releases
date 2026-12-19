import { describe, expect, it } from "@effect/vitest";

import { chatMentionsIn, type ChatMentionCandidate } from "./chatMentions.ts";
import {
  type ChatDraftReplyMention,
  decodeChatDrafts,
  encodeChatDrafts,
} from "./fwaiChatDrafts.ts";
import {
  chatDraftWithText,
  chatReplyMentionDraft,
  chatReplyMentionStep,
} from "./fwaiChatReplyMention.ts";

const candidates: ReadonlyArray<ChatMentionCandidate> = [
  { userId: "b1", username: "Reviewer", kind: "bot" },
  { userId: "b2", username: "PR Writer", kind: "bot" },
  { userId: "b4", username: "PR", kind: "bot" },
  { userId: "b3", username: "Sleeper", kind: "bot", disabled: true },
  { userId: "usr_alice", username: "alice", kind: "user" },
];

interface Composer {
  text: string;
  caret: number;
  mention: ChatDraftReplyMention | undefined;
}

/** A composer answering messages in turn, as the reply chip changes. */
const composer = (text = "") => {
  const state: Composer = { text, caret: text.length, mention: undefined };
  return {
    state,
    replyTo: (reply: { readonly seq: number; readonly botId?: string } | undefined) => {
      Object.assign(
        state,
        chatReplyMentionDraft({
          text: state.text,
          caret: state.caret,
          mention: state.mention,
          reply,
          candidates,
        }),
      );
    },
    type: (text: string) => {
      state.text = text;
      state.caret = text.length;
      state.mention = chatDraftWithText(
        { text: "", uploads: [], ...(state.mention ? { replyMention: state.mention } : {}) },
        text,
        candidates,
      ).replyMention;
    },
  };
};

describe("chatReplyMentionDraft", () => {
  it("names the AI answered at the start, caret after it, and it is sent as a mention", () => {
    const draft = composer("please check");
    draft.replyTo({ seq: 7, botId: "b1" });
    expect(draft.state).toEqual({
      text: "@Reviewer please check",
      caret: "@Reviewer ".length,
      mention: { seq: 7, botId: "b1", text: "@Reviewer" },
    });
    expect(chatMentionsIn(draft.state.text, candidates)).toEqual([{ kind: "bot", id: "b1" }]);
  });

  it("answering a person or a paused or removed AI names no one", () => {
    for (const reply of [{ seq: 3 }, { seq: 4, botId: "b3" }, { seq: 5, botId: "gone" }]) {
      const draft = composer("hi");
      draft.replyTo(reply);
      expect(draft.state).toEqual({ text: "hi", caret: 2, mention: undefined });
    }
  });

  it("takes its @ back on a switch to a person or on cancel, and keeps a typed one", () => {
    for (const next of [{ seq: 3 }, undefined]) {
      const draft = composer();
      draft.replyTo({ seq: 7, botId: "b1" });
      draft.type("@Reviewer ship it, @alice and @PR Writer too");
      draft.replyTo(next);
      expect(draft.state.text).toBe("ship it, @alice and @PR Writer too");
      expect(draft.state.mention).toBeUndefined();
    }
  });

  it("switching between AIs swaps the name, and between one AI's messages keeps it once", () => {
    const draft = composer();
    draft.replyTo({ seq: 7, botId: "b1" });
    draft.type("@Reviewer go");
    draft.replyTo({ seq: 9, botId: "b2" });
    expect(draft.state.text).toBe("@PR Writer go");
    draft.replyTo({ seq: 10, botId: "b2" });
    expect(draft.state).toMatchObject({
      text: "@PR Writer go",
      mention: { seq: 10, botId: "b2" },
    });
  });

  it("does nothing once the writer deleted or moved the @ it put", () => {
    const deleted = composer();
    deleted.replyTo({ seq: 7, botId: "b1" });
    deleted.type("@Revie");
    deleted.type("hello @Reviewer");
    expect(deleted.state.mention).toBeUndefined();
    deleted.replyTo({ seq: 3 });
    expect(deleted.state.text).toBe("hello @Reviewer");

    const edited = composer();
    edited.replyTo({ seq: 7, botId: "b1" });
    edited.type("@Reviewer, look");
    edited.replyTo(undefined);
    expect(edited.state.text).toBe("@Reviewer, look");

    const prefixed = composer();
    prefixed.replyTo({ seq: 7, botId: "b1" });
    prefixed.type("so @Reviewer ");
    prefixed.replyTo(undefined);
    expect(prefixed.state.text).toBe("so @Reviewer ");
  });

  it("an @ left without its space at the end still goes back, and leaves the text as it was", () => {
    const draft = composer("  indented");
    draft.replyTo({ seq: 7, botId: "b1" });
    expect(draft.state.text).toBe("@Reviewer   indented");
    draft.replyTo(undefined);
    expect(draft.state.text).toBe("  indented");

    const bare = composer();
    bare.replyTo({ seq: 7, botId: "b1" });
    bare.type("@Reviewer");
    bare.replyTo(undefined);
    expect(bare.state).toEqual({ text: "", caret: 0, mention: undefined });
  });

  it("an AI the text already names is not named twice, and that name is the writer's", () => {
    const draft = composer("ask @reviewer about it");
    draft.replyTo({ seq: 7, botId: "b1" });
    expect(draft.state).toEqual({ text: "ask @reviewer about it", caret: 22, mention: undefined });

    const atStart = composer("@Reviewer again");
    atStart.replyTo({ seq: 7, botId: "b1" });
    atStart.replyTo(undefined);
    expect(atStart.state.text).toBe("@Reviewer again");
  });
});

describe("names that start another's", () => {
  it("an @ of a longer name is not the AI answered, so it is still named", () => {
    const draft = composer("ask @PR Writer to draft");
    draft.replyTo({ seq: 11, botId: "b4" });
    expect(draft.state.text).toBe("@PR ask @PR Writer to draft");
    expect(chatMentionsIn(draft.state.text, candidates)).toEqual([
      { kind: "bot", id: "b2" },
      { kind: "bot", id: "b4" },
    ]);
  });

  it("typing that makes the auto @ a longer name leaves it to the writer", () => {
    const draft = composer();
    draft.replyTo({ seq: 11, botId: "b4" });
    expect(draft.state.text).toBe("@PR ");
    draft.type("@PR Writer please check");
    expect(draft.state.mention).toBeUndefined();
    draft.replyTo(undefined);
    expect(draft.state.text).toBe("@PR Writer please check");
  });
});

/**
 * The composer's hook in small: the answer picked (`chosen` until settled), the group's AIs
 * arriving (`ready`), and what it does to the text each time either changes.
 */
const liveComposer = (input: { readonly restoredSeq?: number; readonly ready: boolean }) => {
  const draft = composer();
  let handled = input.restoredSeq;
  let replySeq = input.restoredSeq;
  let botId: string | undefined;
  let chosen = false;
  let ready = input.ready;
  const settle = () => {
    const step = chatReplyMentionStep({ handled, replySeq, chosen, ready });
    if (step === "none") return step;
    if (step === "apply" || !chosen) handled = replySeq;
    if (step === "apply") chosen = false;
    draft.replyTo(
      step === "apply" && replySeq !== undefined
        ? { seq: replySeq, ...(botId === undefined ? {} : { botId }) }
        : undefined,
    );
    return step;
  };
  return {
    draft,
    pick: (seq: number | undefined, bot?: string) => {
      replySeq = seq;
      botId = bot;
      chosen = seq !== undefined;
      return settle();
    },
    load: () => {
      ready = true;
      return settle();
    },
  };
};

describe("chatReplyMentionStep", () => {
  it("an AI's message picked before the group's AIs are known is named once they are", () => {
    const live = liveComposer({ ready: false });
    expect(live.pick(7, "b1")).toBe("takeBack");
    expect(live.draft.state.text).toBe("");
    expect(live.load()).toBe("apply");
    expect(live.draft.state.text).toBe("@Reviewer ");
  });

  it("a switch while they load takes nothing wrongly, and names the last AI picked", () => {
    const live = liveComposer({ ready: false });
    live.pick(7, "b1");
    live.pick(9, "b2");
    expect(live.draft.state.text).toBe("");
    live.load();
    expect(live.draft.state.text).toBe("@PR Writer ");
    live.pick(3);
    expect(live.draft.state.text).toBe("");
  });

  it("an answer read back with the draft is settled: its deleted @ stays deleted", () => {
    const live = liveComposer({ restoredSeq: 7, ready: false });
    live.draft.state.text = "plain words";
    expect(live.load()).toBe("none");
    expect(live.draft.state.text).toBe("plain words");
    expect(live.pick(undefined)).toBe("takeBack");
    expect(live.draft.state.text).toBe("plain words");
  });

  it("an answer picked before the composer read its draft is still named (mobile)", () => {
    // The composer mounts with the answer already in its draft, but picked in this session.
    const live = liveComposer({ restoredSeq: 7, ready: true });
    expect(live.pick(7, "b1")).toBe("apply");
    expect(live.draft.state.text).toBe("@Reviewer ");
  });
});

describe("the auto @ in a kept draft", () => {
  it("is stored with the draft and read back", () => {
    const draft = {
      text: "@Reviewer go",
      uploads: [],
      replyTo: { seq: 7, authorName: "Reviewer", preview: "Both fixed.", botId: "b1" },
      replyMention: { seq: 7, botId: "b1", text: "@Reviewer" },
    };
    expect(decodeChatDrafts(encodeChatDrafts({ g1: draft }))).toEqual({ g1: draft });
  });

  it("a draft kept before it existed still reads", () => {
    const raw = JSON.stringify({
      version: 1,
      drafts: {
        g1: { text: "hi", uploads: [], replyTo: { seq: 3, authorName: "a", preview: "" } },
      },
    });
    expect(decodeChatDrafts(raw).g1?.replyMention).toBeUndefined();
  });

  it("is dropped as the text moves it", () => {
    const draft = {
      text: "@Reviewer ",
      uploads: [],
      replyMention: { seq: 7, botId: "b1", text: "@Reviewer" },
    };
    expect(chatDraftWithText(draft, "@Reviewer go", candidates).replyMention).toEqual(
      draft.replyMention,
    );
    expect(chatDraftWithText(draft, "go", candidates).replyMention).toBeUndefined();
    expect("replyMention" in chatDraftWithText(draft, "", candidates)).toBe(false);
  });
});
