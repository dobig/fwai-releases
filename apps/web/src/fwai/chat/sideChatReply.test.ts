import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { resolveCitationPhase } from "../../components/chat/citationProcedure";
import { assistantCitationFromLocation } from "../../lib/assistantCitationNavigation";
import { type ThreadPopout, useThreadPopoutStore } from "../../threadPopoutStore";
import { isSideChatReplyActivation, missed, openSideChatReply } from "./sideChatReply";

// The parent-tab route is the quote route's own (`assistantCitationRoute`); these cover what this
// opening adds: its activation, and a side chat in its own window.

const environmentId = EnvironmentId.make("env-1");
const sideChat = ThreadId.make("chat-bot-topic-label-events");
const parent = ThreadId.make("label-events-bot");
const messageId = MessageId.make("answer-207");

const sideChatShell = () => ({ lineage: { sideChat: true, parentThreadId: parent } }) as never;

const open = (readShell?: Parameters<typeof openSideChatReply>[2]) => {
  const navigate = vi.fn((_options: unknown) => Promise.resolve());
  openSideChatReply(
    navigate as never,
    {
      environmentId,
      threadId: sideChat,
      messageId,
      quote: true,
      hint: "**Needs you: #872** an expired pairing link still shows the environment name.",
    },
    readShell,
  );
  return navigate;
};

const poppedOut = (threadId: ThreadId) =>
  ({
    key: `env-1:${threadId}`,
    threadRef: scopeThreadRef(environmentId, threadId),
    window: {} as Window,
  }) as ThreadPopout;

interface Navigation {
  readonly params: { readonly threadId: string };
  readonly hash: string;
  readonly state: { readonly assistantCitationActivation: string };
}

afterEach(() => {
  vi.unstubAllGlobals();
  useThreadPopoutStore.setState({ popouts: [], citations: {} });
});

describe("opening a group request's side chat at its answer", () => {
  it("goes to the answer with a fresh activation each time, so the same one lands again", () => {
    const first = open().mock.calls[0]![0] as Navigation;
    expect(first.params.threadId).toBe(sideChat);
    expect(assistantCitationFromLocation(`/#${first.hash}`)?.messageId).toBe(messageId);
    expect(isSideChatReplyActivation(first.state.assistantCitationActivation)).toBe(true);
    const again = open().mock.calls[0]![0] as Navigation;
    expect(again.state.assistantCitationActivation).not.toBe(
      first.state.assistantCitationActivation,
    );
  });

  it("says when its message is gone to the opening that asked, once, and to no earlier one", () => {
    const misses: Array<string> = [];
    const [first, second] = ["first", "second"].map((name) => {
      const navigate = vi.fn((_options: unknown) => Promise.resolve());
      openSideChatReply(navigate as never, {
        environmentId,
        threadId: sideChat,
        messageId,
        quote: false,
        hint: "",
        onMiss: () => misses.push(name),
      });
      return (navigate.mock.calls[0]![0] as Navigation).state.assistantCitationActivation;
    });
    expect([first!, second!, second!, "a quote"].map(missed)).toEqual([true, true, true, false]);
    expect(misses).toEqual(["second"]);
  });

  it("shows it in the side chat's own window when it has one, leaving this window alone", () => {
    vi.stubGlobal("window", {});
    useThreadPopoutStore.setState({ popouts: [poppedOut(sideChat)] });
    const navigate = open();
    expect(navigate).not.toHaveBeenCalled();
    const shown = useThreadPopoutStore.getState().citations[`env-1:${sideChat}`];
    expect(shown?.citation.messageId).toBe(messageId);
    expect(isSideChatReplyActivation(shown?.activation ?? "")).toBe(true);
  });

  it("opens a side chat as its parent's tab, or on its own page while the parent is popped out", () => {
    const onTab = open(sideChatShell).mock.calls[0]![0] as Navigation;
    expect(onTab.params.threadId).toBe(parent);

    vi.stubGlobal("window", {});
    useThreadPopoutStore.setState({ popouts: [poppedOut(parent)] });
    const own = open(sideChatShell).mock.calls[0]![0] as Navigation;
    expect(own.params.threadId).toBe(sideChat);
    expect(assistantCitationFromLocation(`/#${own.hash}`)?.messageId).toBe(messageId);
    expect(isSideChatReplyActivation(own.state.assistantCitationActivation)).toBe(true);
    expect(useThreadPopoutStore.getState().citations).toEqual({});
  });
});

describe("opening a failed request's side chat at the request", () => {
  const request = MessageId.make("chat-bot:delivery-207");
  const phase = (key: string) =>
    resolveCitationPhase({
      history: { _tag: "found" },
      messageId: request,
      entries: [
        { kind: "message", id: "entry-1", message: { id: request, role: "user" } },
      ] as never,
      rows: [{ kind: "message", id: "row-1", message: { id: request } }] as never,
      key,
    });

  it("lands on the request's own message, which a quote never names", () => {
    const opened = open().mock.calls[0]![0] as Navigation;
    expect(phase(opened.state.assistantCitationActivation)).toEqual({
      _tag: "ready",
      rowId: "row-1",
    });
    expect(phase("quote-link")).toEqual({ _tag: "failed" });
  });
});
