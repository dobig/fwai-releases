import {
  type ChatDraft,
  type ChatDraftReply,
  type ChatDraftStore,
  EMPTY_CHAT_DRAFT,
  makeChatDraftStore,
} from "@t3tools/client-runtime/state/chat";
import { useSyncExternalStore } from "react";

import { writeFileAtomically } from "../../lib/atomic-file";
import { useChatSelfId } from "./chatPeople";

// fwai: chat composer drafts in the documents folder next to a thread's drafts, one file per
// account, so another account on this phone never sees them.

const DIRECTORY = "fwai-chat-drafts";
const stores = new Map<string, ChatDraftStore>();

const fileFor = async (accountId: string) => {
  const { Directory, File, Paths } = await import("expo-file-system");
  const directory = new Directory(Paths.document, DIRECTORY);
  directory.create({ idempotent: true, intermediates: true });
  return new File(directory, `${accountId.replaceAll(/[^A-Za-z0-9_-]/gu, "_")}.json`);
};

const storeFor = (accountId: string) => {
  const held = stores.get(accountId);
  if (held !== undefined) return held;
  const store = makeChatDraftStore({
    read: async () => {
      const file = await fileFor(accountId);
      return file.exists ? await file.text() : null;
    },
    write: async (raw) => writeFileAtomically(await fileFor(accountId), raw),
  });
  stores.set(accountId, store);
  return store;
};

const noSubscription = () => () => {};

/** Changes one draft from what it holds now, so two writers never undo each other. */
const updateDraft = (
  store: ChatDraftStore,
  conversationId: string,
  change: (draft: ChatDraft) => ChatDraft,
) => store.set(conversationId, change(store.get(conversationId) ?? EMPTY_CHAT_DRAFT));

/**
 * Answers picked in this session whose auto `@AI` the composer has yet to settle, by account and
 * conversation. Not kept with the draft: one read back later was settled before.
 */
const chosenReplies = new Map<string, number>();
const chosenKey = (accountId: string, conversationId: string) => `${accountId}\n${conversationId}`;

/** Sets (or, with none, drops) the message a conversation's draft answers. */
export function setChatDraftReply(
  accountId: string,
  conversationId: string,
  reply: ChatDraftReply | undefined,
) {
  if (reply === undefined) chosenReplies.delete(chosenKey(accountId, conversationId));
  else chosenReplies.set(chosenKey(accountId, conversationId), reply.seq);
  updateDraft(storeFor(accountId), conversationId, ({ replyTo: _drop, ...draft }) =>
    reply === undefined ? draft : { ...draft, replyTo: reply },
  );
}

/** Whether `seq` was picked in this session and its auto `@` is not settled yet. */
export function chatReplyChosen(accountId: string, conversationId: string, seq: number) {
  return chosenReplies.get(chosenKey(accountId, conversationId)) === seq;
}

/** The composer settled the auto `@` for the answer picked. */
export function settleChatReplyChosen(accountId: string, conversationId: string) {
  chosenReplies.delete(chosenKey(accountId, conversationId));
}

/** The seq a conversation's draft answers now, read when called rather than subscribed to. */
export function chatDraftReplySeq(accountId: string, conversationId: string) {
  return storeFor(accountId).get(conversationId)?.replyTo?.seq;
}

/**
 * The seq the conversation's draft answers. Only that number is subscribed to, so the message
 * list does not render again as the draft's text changes.
 */
export function useChatDraftReplySeq(conversationId: string) {
  const accountId = useChatSelfId();
  const store = accountId === null ? null : storeFor(accountId);
  return useSyncExternalStore(store?.subscribe ?? noSubscription, () =>
    store === null ? undefined : store.get(conversationId)?.replyTo?.seq,
  );
}

/**
 * The conversation's stored draft (undefined until the file was read) and a way to keep a new
 * one. Without a signed-in account nothing is kept.
 */
export function useChatDraft(conversationId: string) {
  const accountId = useChatSelfId();
  const store = accountId === null ? null : storeFor(accountId);
  const draft = useSyncExternalStore(store?.subscribe ?? noSubscription, () =>
    store === null ? null : store.get(conversationId),
  );
  return {
    /** Null without an account; undefined while the stored drafts are read. */
    draft,
    update: (change: (draft: ChatDraft) => ChatDraft) => {
      if (store !== null) updateDraft(store, conversationId, change);
    },
  };
}
