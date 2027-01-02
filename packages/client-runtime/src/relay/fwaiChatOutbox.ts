import type { ChatMention, ChatMessageAttachment } from "@t3tools/contracts";
import * as Context from "effect/Context";

// fwai: chat messages this device wrote and has not seen in the conversation yet, per account,
// in a store of their own next to the chat history (FwaiChatStore): the history's schema version
// stays as it is, so older code that opens it after a rollback still can. A row goes once its
// message is in the history, or when the person deletes it.

/**
 * `queued`: goes out by itself, offline included, for a day from `attemptAt`. `sent`: the relay
 * stored it as `seq`; shown until the history holds it. `failed`: sent again or deleted by hand.
 */
export type ChatOutboxState = "queued" | "sent" | "failed";

export interface ChatOutboxRow {
  readonly clientMessageId: string;
  readonly conversationId: string;
  readonly body: string;
  readonly mentions: ReadonlyArray<ChatMention>;
  /** Uploaded before it was written; the send names them. */
  readonly attachments?: ReadonlyArray<ChatMessageAttachment>;
  readonly replyToSeq?: number;
  /** When it was written, as its bubble shows it. */
  readonly createdAt: string;
  /** A conversation's rows go out in this order. */
  readonly order: number;
  /** The channel's id for the current attempt: kept while it has no answer, new when resent. */
  readonly messageId: string;
  /** When the current attempt's day started, in ms. */
  readonly attemptAt: number;
  readonly state: ChatOutboxState;
  /**
   * An attempt left the device and has no answer: it may already be in the conversation. False
   * again once the relay refused it.
   */
  readonly maybeSent: boolean;
  readonly seq?: number;
  /** A failed row's reason, as `ChatFailure` names it. */
  readonly failure?: string;
}

export interface ChatOutboxHandle {
  readonly accountId: string;
  /** False for memory: what it holds goes with the app. */
  readonly persistent: boolean;
  /** Every row, in the order they go out. */
  readonly list: () => Promise<ReadonlyArray<ChatOutboxRow>>;
  readonly get: (clientMessageId: string) => Promise<ChatOutboxRow | undefined>;
  readonly put: (row: ChatOutboxRow) => Promise<void>;
  /**
   * Changes a row in one storage transaction; undefined, and nothing written, when it is gone
   * (another tab or window deleted it).
   */
  readonly update: (
    clientMessageId: string,
    f: (row: ChatOutboxRow) => ChatOutboxRow,
  ) => Promise<ChatOutboxRow | undefined>;
  readonly remove: (clientMessageId: string) => Promise<void>;
  readonly close: () => Promise<void>;
}

/** What each platform provides: rows by client message id, read and written in transactions. */
export interface ChatOutboxBackend {
  readonly accountId: string;
  readonly persistent: boolean;
  readonly transact: <A>(f: (tx: ChatOutboxTx) => Promise<A>) => Promise<A>;
  readonly all: () => Promise<ReadonlyArray<ChatOutboxRow>>;
  readonly close: () => Promise<void>;
}

export interface ChatOutboxTx {
  readonly get: (clientMessageId: string) => Promise<ChatOutboxRow | undefined>;
  readonly put: (row: ChatOutboxRow) => Promise<void>;
  readonly delete: (clientMessageId: string) => Promise<void>;
}

const compareOutboxRows = (a: ChatOutboxRow, b: ChatOutboxRow) =>
  a.order !== b.order
    ? a.order - b.order
    : a.clientMessageId < b.clientMessageId
      ? -1
      : a.clientMessageId > b.clientMessageId
        ? 1
        : 0;

export function makeOutboxHandle(backend: ChatOutboxBackend): ChatOutboxHandle {
  return {
    accountId: backend.accountId,
    persistent: backend.persistent,
    list: async () => [...(await backend.all())].sort(compareOutboxRows),
    get: (clientMessageId) => backend.transact((tx) => tx.get(clientMessageId)),
    put: (row) => backend.transact((tx) => tx.put(row)),
    update: (clientMessageId, f) =>
      backend.transact(async (tx) => {
        const held = await tx.get(clientMessageId);
        if (held === undefined) return undefined;
        const next = f(held);
        await tx.put(next);
        return next;
      }),
    remove: (clientMessageId) => backend.transact((tx) => tx.delete(clientMessageId)),
    close: backend.close,
  };
}

function memoryBackend(
  accountId: string,
  rows: Map<string, ChatOutboxRow>,
  persistent: boolean,
): ChatOutboxBackend {
  return {
    accountId,
    persistent,
    transact: async (f) =>
      f({
        get: async (id) => rows.get(id),
        put: async (row) => void rows.set(row.clientMessageId, row),
        delete: async (id) => void rows.delete(id),
      }),
    all: async () => [...rows.values()],
    close: async () => undefined,
  };
}

/** Opens and deletes per-account outboxes. The default keeps them in memory. */
export interface ChatOutboxFactory {
  /** Fails when it cannot be opened; chat then keeps unsent messages in memory, as before. */
  readonly open: (accountId: string) => Promise<ChatOutboxHandle>;
  /** With the account's chat history, or when that history is not on this device. */
  readonly destroy: (accountId: string) => Promise<void>;
  readonly memory: (accountId: string) => ChatOutboxHandle;
}

export const memoryChatOutbox = (accountId: string): ChatOutboxHandle =>
  makeOutboxHandle(memoryBackend(accountId, new Map(), false));

export const memoryChatOutboxFactory: ChatOutboxFactory = {
  open: async (accountId) => memoryChatOutbox(accountId),
  destroy: async () => undefined,
  memory: memoryChatOutbox,
};

/** Outboxes that survive close and reopen in this process, for tests (a restart, a second tab). */
export function makeTestChatOutboxFactory() {
  const accounts = new Map<string, Map<string, ChatOutboxRow>>();
  const factory: ChatOutboxFactory = {
    open: async (accountId) => {
      let rows = accounts.get(accountId);
      if (rows === undefined) {
        rows = new Map();
        accounts.set(accountId, rows);
      }
      return makeOutboxHandle(memoryBackend(accountId, rows, true));
    },
    destroy: async (accountId) => void accounts.delete(accountId),
    memory: memoryChatOutbox,
  };
  return { factory, accounts };
}

/** The platform's outbox. Web, desktop and mobile provide a persistent one; the default forgets. */
export class FwaiChatOutbox extends Context.Reference<ChatOutboxFactory>(
  "@t3tools/client-runtime/relay/fwaiChatOutbox/FwaiChatOutbox",
  { defaultValue: () => memoryChatOutboxFactory },
) {}
