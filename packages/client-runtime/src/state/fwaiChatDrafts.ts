import {
  CHAT_ATTACHMENT_PENDING_TTL_SECONDS,
  ChatMessageAttachment,
  type ChatMessageAttachment as ChatMessageAttachmentType,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

// fwai: a chat conversation's unsent composer, kept per account like a thread's draft: the text,
// the uploads it names and the message it answers. Each platform keeps the file where it keeps a
// thread's drafts (localStorage on web, the documents folder on mobile).

/** The message a draft answers, as the composer shows it. */
export const ChatDraftReply = Schema.Struct({
  seq: Schema.Number,
  authorName: Schema.NullOr(Schema.String),
  /** The answered text as it read when picked, one line. */
  preview: Schema.String,
  /** The AI that wrote it, when one did: answering an AI names it in the text. */
  botId: Schema.optional(Schema.String),
});
export type ChatDraftReply = typeof ChatDraftReply.Type;

/** The `@AI` answering an AI put at the start of the text, so a change of answer takes it back. */
export const ChatDraftReplyMention = Schema.Struct({
  seq: Schema.Number,
  botId: Schema.String,
  /** What was put there: `@name`, without the space after it. */
  text: Schema.String,
});
export type ChatDraftReplyMention = typeof ChatDraftReplyMention.Type;

const ChatDraftUpload = Schema.Struct({
  attachment: ChatMessageAttachment,
  /** Epoch ms: the relay drops an unsent upload a day after it took it. */
  uploadedAt: Schema.Number,
});
export type ChatDraftUpload = typeof ChatDraftUpload.Type;

export const ChatDraft = Schema.Struct({
  text: Schema.String,
  uploads: Schema.Array(ChatDraftUpload),
  replyTo: Schema.optional(ChatDraftReply),
  replyMention: Schema.optional(ChatDraftReplyMention),
});
export type ChatDraft = typeof ChatDraft.Type;

export const EMPTY_CHAT_DRAFT: ChatDraft = { text: "", uploads: [] };

const ChatDraftsFile = Schema.Struct({
  version: Schema.Literal(1),
  drafts: Schema.Record(Schema.String, ChatDraft),
});

const decodeFile = Schema.decodeUnknownOption(Schema.fromJsonString(ChatDraftsFile));
const encodeFile = Schema.encodeSync(Schema.fromJsonString(ChatDraftsFile));

/** An upload is dropped from a draft an hour before the relay would refuse it. */
const UPLOAD_KEPT_MS = (CHAT_ATTACHMENT_PENDING_TTL_SECONDS - 60 * 60) * 1_000;

const chatDraftIsEmpty = (draft: ChatDraft) =>
  draft.text.trim() === "" && draft.uploads.length === 0 && draft.replyTo === undefined;

/** The draft without uploads the relay no longer holds; unchanged when all still live. */
const liveChatDraft = (draft: ChatDraft, nowMs: number): ChatDraft => {
  const uploads = draft.uploads.filter((upload) => nowMs - upload.uploadedAt < UPLOAD_KEPT_MS);
  return uploads.length === draft.uploads.length ? draft : { ...draft, uploads };
};

/** A stored file's drafts; nothing for one unreadable or of another version. */
export const decodeChatDrafts = (raw: string | null): Readonly<Record<string, ChatDraft>> => {
  if (raw === null) return {};
  return Option.match(decodeFile(raw), { onNone: () => ({}), onSome: (file) => file.drafts });
};

export const encodeChatDrafts = (drafts: Readonly<Record<string, ChatDraft>>): string =>
  encodeFile({ version: 1, drafts });

export interface ChatDraftStorage {
  readonly read: () => Promise<string | null>;
  readonly write: (raw: string) => Promise<void>;
}

/** One account's drafts, read once and written whole on every change, in order. */
export interface ChatDraftStore {
  /** Undefined until the stored file was read; the same object until the draft changes. */
  readonly get: (conversationId: string) => ChatDraft | undefined;
  readonly loaded: () => boolean;
  /** An empty draft removes the conversation's entry. */
  readonly set: (conversationId: string, draft: ChatDraft) => void;
  readonly subscribe: (listener: () => void) => () => void;
}

export function makeChatDraftStore(
  storage: ChatDraftStorage,
  now: () => number = Date.now,
): ChatDraftStore {
  let drafts: Readonly<Record<string, ChatDraft>> | undefined;
  const listeners = new Set<() => void>();
  let writing = Promise.resolve();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  void storage
    .read()
    .catch(() => null)
    .then((raw) => {
      const read = Object.fromEntries(
        Object.entries(decodeChatDrafts(raw)).map(([id, draft]) => [
          id,
          liveChatDraft(draft, now()),
        ]),
      );
      // A change made before the file was read wins over what it held.
      drafts = { ...read, ...drafts };
      notify();
    });
  return {
    get: (conversationId) => {
      if (drafts === undefined) return undefined;
      // The same object until it changes: React reads it as a store snapshot.
      return drafts[conversationId] ?? EMPTY_CHAT_DRAFT;
    },
    loaded: () => drafts !== undefined,
    set: (conversationId, draft) => {
      const next: Record<string, ChatDraft> = { ...drafts };
      if (chatDraftIsEmpty(draft)) {
        if (!(conversationId in next)) return;
        delete next[conversationId];
      } else next[conversationId] = draft;
      drafts = next;
      const raw = encodeChatDrafts(next);
      writing = writing.then(() => storage.write(raw)).catch(() => undefined);
      notify();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** The uploads a composer holds ready, as a draft keeps them. */
export const chatDraftUploads = (
  ready: ReadonlyArray<ChatMessageAttachmentType>,
  previous: ReadonlyArray<ChatDraftUpload>,
  nowMs: number,
): ReadonlyArray<ChatDraftUpload> =>
  ready.map(
    (attachment) =>
      previous.find((upload) => upload.attachment.id === attachment.id) ?? {
        attachment,
        uploadedAt: nowMs,
      },
  );
