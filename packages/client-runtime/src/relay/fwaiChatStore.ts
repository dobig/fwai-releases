import type {
  ChatConversationSummary,
  ChatMessage,
  RelayChatMessagesResponse,
} from "@t3tools/contracts";
import * as Context from "effect/Context";

import { mergeChatSummary } from "./fwaiChatSummary.ts";

// fwai: the device's own copy of chat history, per account. Devices hold the history; the relay
// keeps a message only until every recipient has it on a device (at most 30 days). Every write
// is one storage transaction that reads the current row and computes the next one, so tabs and
// windows sharing a store never write back a stale value (plan §2.2, §11 R1–R10).

/** Per-conversation sync state, as stored. */
export interface ChatLocalMeta {
  readonly id: string;
  /** The relay's latest summary, merged as `mergeChatSummary` merges them. */
  readonly summary: ChatConversationSummary | undefined;
  /** This device holds every readable message the relay still keeps in `[tailFrom, syncedSeq]`. */
  readonly syncedSeq: number;
  /** Every change with a revision up to here is on this device (as a row or in `changes`). */
  readonly syncedRevision: number;
  readonly tailFrom: number;
  /** Where the relay had dropped what this device missed: a banner shows before each. */
  readonly gapAt: ReadonlyArray<number>;
  /** The newest seq a push named; past `syncedSeq` it is read. */
  readonly hintedSeq: number;
  /** The relay's delivered cursor for this account, as it last answered. */
  readonly ackedSeq: number;
  /** AI names by id, kept after an AI is removed so its old replies still have one. */
  readonly botNames: Readonly<Record<string, string>>;
}

export interface ChatLocalMetaView extends ChatLocalMeta {
  /** The oldest message held, read in the same transaction; never stored. */
  readonly oldestSeq: number | undefined;
}

export type ChatFileStatus = "pending" | "saved" | "failed" | "expired";

/** An image or file this device keeps; `data` is a Blob on web, a file URI on mobile. */
export interface ChatLocalFile {
  readonly fileId: string;
  readonly conversationId: string;
  /** Null for the sender's own upload until the send returns its seq. */
  readonly seq: number | null;
  readonly kind: "image" | "file";
  readonly name: string;
  readonly mimeType: string;
  readonly size: number;
  readonly status: ChatFileStatus;
  readonly attempts: number;
  readonly data?: unknown;
}

type Page = Pick<RelayChatMessagesResponse, "messages" | "hasMore" | "conversation">;

/** What a write does to a conversation's sync state, computed inside the transaction. */
export type ChatMetaOp =
  | { readonly type: "summary"; readonly summary: ChatConversationSummary }
  /** The first page of a conversation this device never synced. */
  | { readonly type: "newest"; readonly page: Page }
  /** A page read with `after`. */
  | { readonly type: "forward"; readonly after: number; readonly page: Page }
  /** A page read with `before`. */
  | { readonly type: "backfill"; readonly before: number; readonly page: Page }
  /** One message: a send's answer or a push. */
  | { readonly type: "send"; readonly message: ChatMessage }
  | { readonly type: "hint"; readonly seq: number }
  | { readonly type: "acked"; readonly deliveredThrough: number }
  | { readonly type: "botNames"; readonly names: Readonly<Record<string, string>> };

export interface ChatWriteResult {
  readonly meta: ChatLocalMetaView;
  /** The rows this write left in `messages`, as stored (the highest revision seen). */
  readonly rows: ReadonlyArray<ChatMessage>;
  /** A single message that did not join `syncedSeq`: not stored, read again from the relay. */
  readonly stale: boolean;
}

export interface ChatChangesResult {
  readonly meta: ChatLocalMetaView;
  /** The newest copy of every changed message: held rows as stored, others as last seen. */
  readonly rows: ReadonlyArray<ChatMessage>;
  /** `syncedRevision` moved: the page joined what was synced. */
  readonly advanced: boolean;
}

export interface ChatSearchRow {
  readonly message: ChatMessage;
  readonly searchText: string;
}

export interface ChatSearchCursor {
  readonly createdAt: string;
  readonly conversationId: string;
  readonly seq: number;
}

/** Inside one storage transaction; every method reads or writes in it. */
export interface ChatTx {
  readonly getMeta: (id: string) => Promise<ChatLocalMeta | undefined>;
  readonly putMeta: (meta: ChatLocalMeta) => Promise<void>;
  readonly getMessage: (id: string, seq: number) => Promise<ChatMessage | undefined>;
  readonly putMessage: (message: ChatMessage, searchText: string) => Promise<void>;
  /** Removes messages below `seq`, with their files; returns the files removed. */
  readonly deleteMessagesBelow: (id: string, seq: number) => Promise<ReadonlyArray<ChatLocalFile>>;
  readonly firstSeq: (id: string) => Promise<number | undefined>;
  readonly getChange: (id: string, seq: number) => Promise<ChatMessage | undefined>;
  readonly putChange: (message: ChatMessage) => Promise<void>;
  readonly deleteChange: (id: string, seq: number) => Promise<void>;
  readonly deleteChangesBelow: (id: string, seq: number) => Promise<void>;
  readonly getFile: (fileId: string) => Promise<ChatLocalFile | undefined>;
  readonly putFile: (file: ChatLocalFile) => Promise<void>;
  readonly deleteFile: (fileId: string) => Promise<void>;
  readonly filesOf: (id: string) => Promise<ReadonlyArray<ChatLocalFile>>;
}

/** What each platform provides; the rules on top are shared. */
export interface ChatStoreBackend {
  readonly accountId: string;
  /** False for memory stores: a device that would forget never vouches for delivery. */
  readonly persistent: boolean;
  readonly transact: <A>(f: (tx: ChatTx) => Promise<A>) => Promise<A>;
  readonly metas: () => Promise<ReadonlyArray<ChatLocalMetaView>>;
  /** Oldest first; the newest `limit` when neither bound is given. */
  readonly range: (
    id: string,
    bounds: { readonly before?: number; readonly after?: number; readonly limit: number },
  ) => Promise<{ readonly messages: ReadonlyArray<ChatMessage>; readonly hasMore: boolean }>;
  /** Newest first, from below `cursor`, every term a substring of `searchText`. */
  readonly search: (input: {
    readonly terms: ReadonlyArray<string>;
    readonly conversationId?: string;
    readonly cursor: ChatSearchCursor | null;
    readonly limit: number;
  }) => Promise<ReadonlyArray<ChatSearchRow>>;
  readonly files: (filter: {
    readonly status: ChatFileStatus;
    readonly limit: number;
  }) => Promise<ReadonlyArray<ChatLocalFile>>;
  readonly close: () => Promise<void>;
}

/** An open store, reached only through the engine's `withStore` (plan §11 A1). */
export interface ChatStoreHandle {
  readonly accountId: string;
  readonly persistent: boolean;
  readonly write: (id: string, op: ChatMetaOp) => Promise<ChatWriteResult>;
  readonly writeMany: (
    entries: ReadonlyArray<{ readonly id: string; readonly op: ChatMetaOp }>,
  ) => Promise<void>;
  readonly applyChanges: (
    id: string,
    messages: ReadonlyArray<ChatMessage>,
    progress: { readonly after: number; readonly reached: number },
  ) => Promise<ChatChangesResult>;
  readonly meta: (id: string) => Promise<ChatLocalMetaView | undefined>;
  /**
   * A page read from the relay for showing only (a search window): each row as this device
   * knows it now, at the highest revision of the page, the stored row and `changes`; rows
   * before what was deleted on this side are left out. Writes nothing.
   */
  readonly overlay: (
    id: string,
    messages: ReadonlyArray<ChatMessage>,
  ) => Promise<ReadonlyArray<ChatMessage>>;
  readonly metas: () => Promise<ReadonlyArray<ChatLocalMetaView>>;
  readonly range: ChatStoreBackend["range"];
  readonly search: ChatStoreBackend["search"];
  readonly getFile: (fileId: string) => Promise<ChatLocalFile | undefined>;
  /** Adds or replaces a file row; a saved row is never turned back into pending. */
  readonly putFile: (file: ChatLocalFile) => Promise<void>;
  /**
   * A download's result for a row still there: one a recall or a clear deleted meanwhile stays
   * deleted (its bytes are not written back). False when there was no row.
   */
  readonly updateFile: (file: ChatLocalFile) => Promise<boolean>;
  /**
   * A file this device opened or found gone: kept only while its message is held and not taken
   * back, so a recall or a clear deletes it with the message. False when it was not kept.
   */
  readonly keepFile: (file: ChatLocalFile) => Promise<ChatKeepResult>;
  readonly deleteFile: (fileId: string) => Promise<void>;
  readonly files: ChatStoreBackend["files"];
  /** The first seq whose image still blocks delivery (pending or failed), if any. */
  readonly blockingSeq: (id: string) => Promise<number | undefined>;
  readonly close: () => Promise<void>;
  /**
   * What platform caches made from this handle's files belong to (web blob URLs): the platform
   * sets it and drops everything in it when the handle closes.
   */
  readonly scope?: object;
}

/**
 * `taken_back`: the message was recalled or deleted on this side, so its files go too.
 * `not_held`: the message is not on this device (a page read around a search hit): the bytes may
 * be shown, not kept.
 */
export type ChatKeepResult = "kept" | "not_held" | "taken_back";

/** Opens and deletes per-account stores. The default keeps everything in memory. */
export interface ChatStoreFactory {
  /** Fails when the store cannot be opened (newer schema, storage refused). */
  readonly open: (accountId: string) => Promise<ChatStoreHandle>;
  /** Whether this device may hold the account's store; never creates one. */
  readonly exists: (accountId: string) => Promise<boolean>;
  /** Only when the person deletes it, with no handle open in this process. */
  readonly destroy: (accountId: string) => Promise<void>;
  /** A store kept only in memory, for when the real one cannot be used. */
  readonly memory: (accountId: string) => ChatStoreHandle;
  /** Called when another tab or window takes the store away (web `versionchange`). */
  readonly onClosedElsewhere?: (listener: (accountId: string) => void) => void;
}

const emptyMeta = (id: string): ChatLocalMeta => ({
  id,
  summary: undefined,
  syncedSeq: 0,
  syncedRevision: 0,
  tailFrom: 0,
  gapAt: [],
  hintedSeq: 0,
  ackedSeq: 0,
  botNames: {},
});

/** Lower-cased, NFKC-folded body and file names; empty for system notes and recalled messages. */
function chatSearchText(message: ChatMessage): string {
  if (message.authorKind === "system" || message.recalled !== undefined) return "";
  return [message.body, ...(message.attachments ?? []).map((file) => file.name)]
    .join("\n")
    .normalize("NFKC")
    .toLowerCase();
}

/** Query terms folded the way `chatSearchText` folds what they are matched against. */
export function chatLocalSearchTerms(query: string): ReadonlyArray<string> {
  const terms = query
    .normalize("NFKC")
    .toLowerCase()
    .split(/\s+/u)
    .filter((term) => term.length > 0);
  return [...new Set(terms)].slice(0, 5);
}

export const matchesTerms = (searchText: string, terms: ReadonlyArray<string>) =>
  terms.length > 0 && terms.every((term) => searchText.includes(term));

/** Newer first: `(createdAt, conversationId, seq)` descending, as both indexes order them. */
const compareNewestFirst = (a: ChatSearchCursor, b: ChatSearchCursor) =>
  a.createdAt !== b.createdAt
    ? a.createdAt < b.createdAt
      ? 1
      : -1
    : a.conversationId !== b.conversationId
      ? a.conversationId < b.conversationId
        ? 1
        : -1
      : b.seq - a.seq;

/** The stored copy wins unless the other carries a newer revision (plan §11 R1). */
const newest = (held: ChatMessage, other: ChatMessage | undefined) =>
  other !== undefined && (other.revision ?? 0) > (held.revision ?? 0) ? other : held;
/** A page read from the relay: as new as what is stored at the same revision, so it replaces it. */
const fresher = (held: ChatMessage, page: ChatMessage) =>
  (page.revision ?? 0) >= (held.revision ?? 0) ? page : held;

const readableFrom = (summary: ChatConversationSummary | undefined) => summary?.readableFrom ?? 1;
/** Below it the relay serves no pages: rows this device does not hold are not taken. */
const lowerOf = (summary: ChatConversationSummary | undefined) =>
  Math.max(readableFrom(summary), summary?.retainedFrom ?? 1);

const view = async (tx: ChatTx, meta: ChatLocalMeta): Promise<ChatLocalMetaView> => ({
  ...meta,
  oldestSeq: await tx.firstSeq(meta.id),
});

/** Image rows for a stored message: added as pending, an upload's own row only gains its seq. */
async function syncFiles(tx: ChatTx, message: ChatMessage) {
  if (message.recalled !== undefined) {
    for (const file of await tx.filesOf(message.conversationId)) {
      if (file.seq === message.seq) await tx.deleteFile(file.fileId);
    }
    return;
  }
  for (const attachment of message.attachments ?? []) {
    const held = await tx.getFile(attachment.id);
    if (held !== undefined) {
      if (held.seq === null) await tx.putFile({ ...held, seq: message.seq });
      continue;
    }
    if (attachment.kind !== "image") continue;
    await tx.putFile({
      fileId: attachment.id,
      conversationId: message.conversationId,
      seq: message.seq,
      kind: "image",
      name: attachment.name,
      mimeType: attachment.mimeType,
      size: attachment.sizeBytes,
      status: "pending",
      attempts: 0,
    });
  }
}

/**
 * The sender's own uploads are stored before the message has a seq. Any message this device
 * learns of (stored or not) gives them its seq; one taken back or deleted on this side (by the
 * message, the held row or a change waiting for it) deletes them instead.
 */
async function linkUploads(
  tx: ChatTx,
  message: ChatMessage,
  domain: { readonly readableFrom: number; readonly lower: number },
) {
  const held = await tx.getMessage(message.conversationId, message.seq);
  // The same domain as rows: held ones from readableFrom, others from lower.
  const outside = message.seq < (held === undefined ? domain.lower : domain.readableFrom);
  // A tombstone carries no attachments: files already linked to its seq go by seq.
  if (message.recalled !== undefined || outside) {
    await dropFilesOf(tx, message.conversationId, message.seq);
  }
  const attachments = message.attachments ?? [];
  if (attachments.length === 0) return;
  const change = await tx.getChange(message.conversationId, message.seq);
  const takenBack =
    outside ||
    message.recalled !== undefined ||
    held?.recalled !== undefined ||
    change?.recalled !== undefined;
  for (const attachment of attachments) {
    const file = await tx.getFile(attachment.id);
    if (file === undefined || file.conversationId !== message.conversationId) continue;
    if (takenBack) await tx.deleteFile(attachment.id);
    else if (file.seq === null) await tx.putFile({ ...file, seq: message.seq });
  }
}

/** A tombstone known for a seq: its files go, whichever row (if any) is stored. */
async function dropFilesOf(tx: ChatTx, conversationId: string, seq: number) {
  for (const file of await tx.filesOf(conversationId)) {
    if (file.seq === seq) await tx.deleteFile(file.fileId);
  }
}

/** Puts a row: held ones always (by revision), new ones only when `insert` and in the domain. */
async function storeRow(
  tx: ChatTx,
  message: ChatMessage,
  options: { readonly insert: boolean; readonly lower: number; readonly readableFrom: number },
): Promise<ChatMessage | undefined> {
  if (message.seq < options.readableFrom) return undefined;
  const held = await tx.getMessage(message.conversationId, message.seq);
  if (held === undefined && (!options.insert || message.seq < options.lower)) return undefined;
  const change = await tx.getChange(message.conversationId, message.seq);
  const merged = newest(held === undefined ? message : fresher(held, message), change);
  await tx.putMessage(merged, chatSearchText(merged));
  if (change !== undefined) await tx.deleteChange(message.conversationId, message.seq);
  await syncFiles(tx, merged);
  return merged;
}

/** Trims to the conversation's domain and drops banners nothing below them is held for. */
async function settle(tx: ChatTx, meta: ChatLocalMeta): Promise<ChatLocalMeta> {
  const from = readableFrom(meta.summary);
  const lower = lowerOf(meta.summary);
  await tx.deleteMessagesBelow(meta.id, from);
  await tx.deleteChangesBelow(meta.id, lower);
  // Files linked to a seq this device does not hold, below where the relay serves pages: their
  // message (and any recall of it) will not come again.
  for (const file of await tx.filesOf(meta.id)) {
    if (
      file.seq !== null &&
      file.seq < lower &&
      (await tx.getMessage(meta.id, file.seq)) === undefined
    ) {
      await tx.deleteFile(file.fileId);
    }
  }
  const oldest = await tx.firstSeq(meta.id);
  const gapAt = meta.gapAt.filter((g) => oldest !== undefined && g > oldest);
  const tailFrom = meta.tailFrom === 0 ? 0 : Math.max(meta.tailFrom, lower);
  return gapAt.length === meta.gapAt.length && tailFrom === meta.tailFrom
    ? meta
    : { ...meta, gapAt, tailFrom };
}

/** The sync-state transition for one write (plan §2.2), inside the transaction. */
async function writeTx(tx: ChatTx, id: string, op: ChatMetaOp): Promise<ChatWriteResult> {
  const current = (await tx.getMeta(id)) ?? emptyMeta(id);
  const incomingSummary =
    op.type === "summary"
      ? op.summary
      : op.type === "newest" || op.type === "forward" || op.type === "backfill"
        ? op.page.conversation
        : undefined;
  const summary =
    incomingSummary === undefined
      ? current.summary
      : mergeChatSummary(current.summary, incomingSummary);
  const from = readableFrom(summary);
  const lower = lowerOf(summary);
  let next: ChatLocalMeta = { ...current, summary };
  const rows: Array<ChatMessage> = [];
  let stale = false;
  const put = async (messages: ReadonlyArray<ChatMessage>, insert: boolean) => {
    for (const message of messages) {
      // Keyed by the conversation written to, whatever the row says.
      const row = message.conversationId === id ? message : { ...message, conversationId: id };
      const stored = await storeRow(tx, row, { insert, lower, readableFrom: from });
      if (stored !== undefined) rows.push(stored);
    }
  };

  // v3.7 #1: rows already held merge by revision wherever they are; rows not held land only in
  // [max(lower, tailFrom), syncedSeq] as the transition leaves it, so nothing unrecorded sits
  // below tailFrom or above syncedSeq.
  const carried =
    op.type === "newest" || op.type === "forward" || op.type === "backfill"
      ? op.page.messages
      : op.type === "send"
        ? [op.message]
        : [];
  for (const message of carried) {
    await linkUploads(
      tx,
      message.conversationId === id ? message : { ...message, conversationId: id },
      { readableFrom: from, lower },
    );
  }
  const mergeHeld = (messages: ReadonlyArray<ChatMessage>) => put(messages, false);
  const insert = (messages: ReadonlyArray<ChatMessage>) => put(messages, true);
  const lastSeq = (messages: ReadonlyArray<ChatMessage>) => messages.at(-1)?.seq ?? 0;

  switch (op.type) {
    case "summary":
    case "hint":
    case "acked":
    case "botNames":
      break;
    case "newest": {
      const page = op.page;
      // `tailFrom` is set by the first sync, also of an empty conversation (seq 0); after it, a
      // newest page only patches what is held.
      if (current.tailFrom > 0) {
        await mergeHeld(page.messages);
        break;
      }
      const kept = page.messages.filter((m) => m.seq >= lower);
      if (kept.length === 0 && page.hasMore) break;
      await insert(kept);
      next = {
        ...next,
        syncedSeq: Math.max(page.conversation.seq, lastSeq(kept)),
        tailFrom: page.hasMore ? Math.max(lower, kept[0]!.seq) : lower,
      };
      break;
    }
    case "forward": {
      const page = op.page;
      const synced = current.syncedSeq;
      if (!(current.tailFrom > 0 && op.after <= synced)) {
        await mergeHeld(page.messages);
        break;
      }
      await mergeHeld(page.messages.filter((m) => m.seq <= synced));
      const newRows = page.messages.filter((m) => m.seq > synced && m.seq >= lower);
      const effectiveFirst =
        newRows[0]?.seq ??
        (!page.hasMore && page.conversation.seq > synced
          ? Math.max(page.conversation.seq + 1, lower)
          : undefined);
      if (effectiveFirst === undefined) break;
      // Any writer that joins judges a gap, from the first row it may keep.
      if (synced > 0 && effectiveFirst > Math.max(synced + 1, from)) {
        next = {
          ...next,
          gapAt: [...next.gapAt.filter((g) => g !== effectiveFirst), effectiveFirst],
          tailFrom: Math.max(next.tailFrom, lower, effectiveFirst),
        };
      }
      await insert(newRows);
      next = {
        ...next,
        syncedSeq: Math.max(synced, lastSeq(newRows), page.hasMore ? 0 : page.conversation.seq),
      };
      break;
    }
    case "backfill": {
      const page = op.page;
      if (current.tailFrom === 0 || current.tailFrom !== op.before) {
        await mergeHeld(page.messages);
        break;
      }
      const kept = page.messages.filter((m) => m.seq >= lower && m.seq < op.before);
      await mergeHeld(page.messages.filter((m) => m.seq < lower || m.seq >= op.before));
      if (kept.length === 0 && page.hasMore) break;
      await insert(kept);
      next = { ...next, tailFrom: page.hasMore ? Math.max(lower, kept[0]!.seq) : lower };
      break;
    }
    case "send": {
      const seq = op.message.seq;
      if (seq <= current.syncedSeq) {
        await mergeHeld([op.message]);
        break;
      }
      const joins =
        current.tailFrom > 0 &&
        seq === current.syncedSeq + 1 &&
        seq >= Math.max(lower, current.tailFrom);
      if (joins) {
        await insert([op.message]);
        next = { ...next, syncedSeq: seq };
      } else {
        stale = true;
        next = { ...next, hintedSeq: Math.max(next.hintedSeq, seq) };
      }
      break;
    }
  }
  if (op.type === "hint") next = { ...next, hintedSeq: Math.max(next.hintedSeq, op.seq) };
  if (op.type === "acked") {
    next = { ...next, ackedSeq: Math.max(next.ackedSeq, op.deliveredThrough) };
  }
  if (op.type === "botNames") next = { ...next, botNames: { ...next.botNames, ...op.names } };
  next = await settle(tx, next);
  await tx.putMeta(next);
  const kept = rows.filter((row) => row.seq >= from);
  return { meta: await view(tx, next), rows: kept, stale };
}

/** Edits and recalls (plan §2.2): held rows by revision, others into `changes` in the domain. */
async function applyChangesTx(
  tx: ChatTx,
  id: string,
  messages: ReadonlyArray<ChatMessage>,
  progress: { readonly after: number; readonly reached: number },
): Promise<ChatChangesResult> {
  const current = (await tx.getMeta(id)) ?? emptyMeta(id);
  const from = readableFrom(current.summary);
  const lower = lowerOf(current.summary);
  const rows: Array<ChatMessage> = [];
  for (const incoming of messages) {
    const message = incoming.conversationId === id ? incoming : { ...incoming, conversationId: id };
    // Before the domain check: an upload linked or named below it goes too.
    await linkUploads(tx, message, { readableFrom: from, lower });
    if (message.seq < from) continue;
    const held = await tx.getMessage(id, message.seq);
    if (held !== undefined) {
      const merged = newest(held, message);
      await tx.putMessage(merged, chatSearchText(merged));
      await syncFiles(tx, merged);
      rows.push(merged);
      continue;
    }
    // Not held: kept in `changes` (inside the domain) for when the row comes, and returned
    // too, so a copy shown from memory (a search window, an unjoined send) is patched.
    const change = message.seq < lower ? undefined : await tx.getChange(id, message.seq);
    const latest = change === undefined ? message : newest(change, message);
    if (message.seq >= lower) await tx.putChange(latest);
    // A recall of a row not held: uploads already linked to its seq go now.
    if (latest.recalled !== undefined) await dropFilesOf(tx, id, message.seq);
    rows.push(latest);
  }
  const advanced = progress.after <= current.syncedRevision;
  const next = await settle(
    tx,
    advanced
      ? { ...current, syncedRevision: Math.max(current.syncedRevision, progress.reached) }
      : current,
  );
  await tx.putMeta(next);
  return { meta: await view(tx, next), rows, advanced };
}

export function makeHandle(backend: ChatStoreBackend): ChatStoreHandle {
  return {
    accountId: backend.accountId,
    persistent: backend.persistent,
    write: (id, op) => backend.transact((tx) => writeTx(tx, id, op)),
    writeMany: (entries) =>
      backend.transact(async (tx) => {
        for (const entry of entries) await writeTx(tx, entry.id, entry.op);
      }),
    applyChanges: (id, messages, progress) =>
      backend.transact((tx) => applyChangesTx(tx, id, messages, progress)),
    meta: (id) =>
      backend.transact(async (tx) => {
        const meta = await tx.getMeta(id);
        return meta === undefined ? undefined : view(tx, meta);
      }),
    overlay: (id, messages) =>
      backend.transact(async (tx) => {
        const summary = (await tx.getMeta(id))?.summary;
        const from = readableFrom(summary);
        const lower = lowerOf(summary);
        const shown: Array<ChatMessage> = [];
        for (const message of messages) {
          if (message.seq < from) continue;
          const held = await tx.getMessage(id, message.seq);
          // Not held and below where the relay still serves pages: a page read before a sweep
          // (its change may be trimmed already) is not shown, as storeRow would not store it.
          if (held === undefined && message.seq < lower) continue;
          const change = await tx.getChange(id, message.seq);
          shown.push(newest(newest(held ?? message, message), change));
        }
        return shown;
      }),
    metas: backend.metas,
    range: backend.range,
    search: backend.search,
    getFile: (fileId) => backend.transact((tx) => tx.getFile(fileId)),
    putFile: (file) =>
      backend.transact(async (tx) => {
        const held = await tx.getFile(file.fileId);
        if (held?.status === "saved" && file.status !== "saved") {
          if (held.seq === null && file.seq !== null) await tx.putFile({ ...held, seq: file.seq });
          return;
        }
        await tx.putFile(file);
      }),
    updateFile: (file) =>
      backend.transact(async (tx) => {
        const held = await tx.getFile(file.fileId);
        if (held === undefined || held.status === "saved") return false;
        await tx.putFile({ ...file, seq: held.seq });
        return true;
      }),
    keepFile: (file) =>
      backend.transact(async (tx) => {
        const held = await tx.getFile(file.fileId);
        if (held?.status === "saved") return "kept";
        if (file.seq === null) return "not_held";
        const meta = await tx.getMeta(file.conversationId);
        if (file.seq < readableFrom(meta?.summary)) return "taken_back";
        const message = await tx.getMessage(file.conversationId, file.seq);
        if (message === undefined) {
          // A recall this device learnt of before the row itself (it waits in `changes`).
          const change = await tx.getChange(file.conversationId, file.seq);
          return change?.recalled !== undefined ? "taken_back" : "not_held";
        }
        if (message.recalled !== undefined) return "taken_back";
        await tx.putFile(file);
        return "kept";
      }),
    deleteFile: (fileId) => backend.transact((tx) => tx.deleteFile(fileId)),
    files: backend.files,
    blockingSeq: (id) =>
      backend.transact(async (tx) => {
        const blocking = (await tx.filesOf(id)).filter(
          (file) =>
            file.kind === "image" &&
            file.seq !== null &&
            (file.status === "pending" || file.status === "failed"),
        );
        return blocking.length === 0 ? undefined : Math.min(...blocking.map((file) => file.seq!));
      }),
    close: backend.close,
  };
}

// The memory store: the default, the fallback when a real store cannot be used, and the model
// every platform store is tested against.

interface MemoryData {
  readonly metas: Map<string, ChatLocalMeta>;
  readonly messages: Map<string, Map<number, { message: ChatMessage; searchText: string }>>;
  readonly changes: Map<string, Map<number, ChatMessage>>;
  readonly files: Map<string, ChatLocalFile>;
}

const emptyData = (): MemoryData => ({
  metas: new Map(),
  messages: new Map(),
  changes: new Map(),
  files: new Map(),
});

function memoryBackend(
  accountId: string,
  data: MemoryData,
  options: {
    readonly persistent: boolean;
    /** A file row went (recall, clear): platform copies of it go too. */
    readonly onFileRemoved?: (fileId: string) => void;
  },
): ChatStoreBackend {
  let queue: Promise<unknown> = Promise.resolve();
  let closed = false;
  const rowsOf = (id: string) => {
    let rows = data.messages.get(id);
    if (rows === undefined) {
      rows = new Map();
      data.messages.set(id, rows);
    }
    return rows;
  };
  const changesOf = (id: string) => {
    let rows = data.changes.get(id);
    if (rows === undefined) {
      rows = new Map();
      data.changes.set(id, rows);
    }
    return rows;
  };
  const check = () => {
    if (closed) throw new DOMException("The store is closed.", "InvalidStateError");
  };
  const tx: ChatTx = {
    getMeta: async (id) => data.metas.get(id),
    putMeta: async (meta) => void data.metas.set(meta.id, meta),
    getMessage: async (id, seq) => data.messages.get(id)?.get(seq)?.message,
    putMessage: async (message, searchText) =>
      void rowsOf(message.conversationId).set(message.seq, { message, searchText }),
    deleteMessagesBelow: async (id, seq) => {
      const rows = data.messages.get(id);
      const removed: Array<ChatLocalFile> = [];
      for (const key of rows?.keys() ?? []) if (key < seq) rows!.delete(key);
      for (const file of data.files.values()) {
        if (file.conversationId === id && file.seq !== null && file.seq < seq) {
          data.files.delete(file.fileId);
          options.onFileRemoved?.(file.fileId);
          removed.push(file);
        }
      }
      return removed;
    },
    firstSeq: async (id) => {
      const keys = [...(data.messages.get(id)?.keys() ?? [])];
      return keys.length === 0 ? undefined : Math.min(...keys);
    },
    getChange: async (id, seq) => data.changes.get(id)?.get(seq),
    putChange: async (message) => void changesOf(message.conversationId).set(message.seq, message),
    deleteChange: async (id, seq) => void data.changes.get(id)?.delete(seq),
    deleteChangesBelow: async (id, seq) => {
      const rows = data.changes.get(id);
      for (const key of rows?.keys() ?? []) if (key < seq) rows!.delete(key);
    },
    getFile: async (fileId) => data.files.get(fileId),
    putFile: async (file) => void data.files.set(file.fileId, file),
    deleteFile: async (fileId) => {
      data.files.delete(fileId);
      options.onFileRemoved?.(fileId);
    },
    filesOf: async (id) => [...data.files.values()].filter((file) => file.conversationId === id),
  };
  return {
    accountId,
    persistent: options.persistent,
    transact: <A>(f: (tx: ChatTx) => Promise<A>) => {
      // One at a time, like a storage transaction.
      const run = queue.then(() => {
        check();
        return f(tx);
      });
      queue = run.catch(() => undefined);
      return run;
    },
    metas: async () => {
      check();
      return [...data.metas.values()].map((meta) => {
        const keys = [...(data.messages.get(meta.id)?.keys() ?? [])];
        return { ...meta, oldestSeq: keys.length === 0 ? undefined : Math.min(...keys) };
      });
    },
    range: async (id, bounds) => {
      check();
      const all = [...(data.messages.get(id)?.values() ?? [])]
        .map((row) => row.message)
        .sort((a, b) => a.seq - b.seq);
      if (bounds.after !== undefined) {
        const rest = all.filter((m) => m.seq > bounds.after!);
        return { messages: rest.slice(0, bounds.limit), hasMore: rest.length > bounds.limit };
      }
      const rest = bounds.before === undefined ? all : all.filter((m) => m.seq < bounds.before!);
      return { messages: rest.slice(-bounds.limit), hasMore: rest.length > bounds.limit };
    },
    search: async ({ terms, conversationId, cursor, limit }) => {
      check();
      const rows = [...data.messages.values()]
        .flatMap((map) => [...map.values()])
        .filter(
          (row) =>
            (conversationId === undefined || row.message.conversationId === conversationId) &&
            matchesTerms(row.searchText, terms),
        )
        .map((row) => ({ row, key: keyOf(row.message) }))
        .filter(({ key }) => cursor === null || compareNewestFirst(cursor, key) < 0)
        .sort((a, b) => compareNewestFirst(a.key, b.key));
      return rows.slice(0, limit).map(({ row }) => row);
    },
    files: async ({ status, limit }) => {
      check();
      return [...data.files.values()].filter((file) => file.status === status).slice(0, limit);
    },
    close: async () => {
      closed = true;
    },
  };
}

const keyOf = (message: ChatMessage): ChatSearchCursor => ({
  createdAt: message.createdAt,
  conversationId: message.conversationId,
  seq: message.seq,
});

/** Never persistent: it is gone with the process, so it never acks. */
export const memoryChatStore = (
  accountId: string,
  options: { readonly onFileRemoved?: (fileId: string) => void } = {},
): ChatStoreHandle =>
  makeHandle(memoryBackend(accountId, emptyData(), { persistent: false, ...options }));

/**
 * A memory store that survives close and reopen in this process, for tests: two handles on one
 * account share the data, as two tabs share an IndexedDB.
 */
export function makeTestChatStoreFactory(options: { readonly persistent?: boolean } = {}) {
  const accounts = new Map<string, MemoryData>();
  const opened: Array<string> = [];
  const factory: ChatStoreFactory = {
    open: async (accountId) => {
      opened.push(accountId);
      let data = accounts.get(accountId);
      if (data === undefined) {
        data = emptyData();
        accounts.set(accountId, data);
      }
      return makeHandle(memoryBackend(accountId, data, { persistent: options.persistent ?? true }));
    },
    exists: async (accountId) => accounts.has(accountId),
    destroy: async (accountId) => void accounts.delete(accountId),
    memory: memoryChatStore,
  };
  return { factory, accounts, opened };
}

export const memoryChatStoreFactory: ChatStoreFactory = {
  open: async (accountId) => memoryChatStore(accountId),
  exists: async () => false,
  destroy: async () => undefined,
  memory: memoryChatStore,
};

/** The platform's store. Web, desktop and mobile provide a persistent one; the default forgets. */
export class FwaiChatStore extends Context.Reference<ChatStoreFactory>(
  "@t3tools/client-runtime/relay/fwaiChatStore/FwaiChatStore",
  { defaultValue: () => memoryChatStoreFactory },
) {}
