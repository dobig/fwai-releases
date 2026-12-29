import { FwaiChatOutbox } from "@t3tools/client-runtime/state/chat";

// fwai: the phone's outbox of unsent chat messages in SQLite, one file per account
// (`fwai-chat-outbox-<key>.db`) beside the history's `fwai-chat-<key>.db`, which keeps its own
// schema version. The database comes from chatOutboxStore.ts (expo-sqlite), or from a test.

type ChatOutboxRow = FwaiChatOutbox.ChatOutboxRow;

/** The part of expo-sqlite's database this store uses. */
export interface ChatOutboxSqliteDatabase {
  readonly execAsync: (source: string) => Promise<void>;
  readonly runAsync: (source: string, ...params: Array<string>) => Promise<unknown>;
  readonly getFirstAsync: <T>(source: string, ...params: Array<string>) => Promise<T | null>;
  readonly getAllAsync: <T>(source: string, ...params: Array<string>) => Promise<Array<T>>;
  readonly closeAsync: () => Promise<void>;
}

/** Where the files are and how they are opened and deleted. */
export interface ChatOutboxSqliteFiles {
  readonly accountKey: (accountId: string) => Promise<string>;
  readonly open: (name: string) => Promise<ChatOutboxSqliteDatabase>;
  readonly exists: (name: string) => boolean;
  readonly remove: (name: string) => Promise<void>;
}

const SCHEMA = `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS rows (client_message_id TEXT PRIMARY KEY NOT NULL, json TEXT NOT NULL);`;

const databaseName = (key: string) => `fwai-chat-outbox-${key}.db`;

async function openBackend(
  files: ChatOutboxSqliteFiles,
  accountId: string,
): Promise<FwaiChatOutbox.ChatOutboxBackend> {
  const db = await files.open(databaseName(await files.accountKey(accountId)));
  // Closed if it cannot be set up (disk full): an open handle would keep the file in use.
  const owner = await (async () => {
    await db.execAsync("PRAGMA busy_timeout = 5000");
    await db.execAsync(SCHEMA);
    const held = await db.getFirstAsync<{ value: string }>(
      "SELECT value FROM meta WHERE key = 'accountId'",
    );
    if (held === null) {
      await db.runAsync("INSERT INTO meta (key, value) VALUES ('accountId', ?)", accountId);
    }
    return held;
  })().catch(async (error: unknown) => {
    await db.closeAsync().catch(() => undefined);
    throw error;
  });
  if (owner !== null && owner.value !== accountId) {
    await db.closeAsync();
    throw new Error("The chat outbox belongs to another account");
  }
  let closed = false;
  // One connection, its statements queued, as the history store does.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <A>(work: () => Promise<A>): Promise<A> => {
    const run = queue.then(() => {
      if (closed) throw new Error("The chat outbox was closed");
      return work();
    });
    queue = run.catch(() => undefined);
    return run;
  };
  const parse = (row: { readonly json: string } | null) =>
    row === null ? undefined : (JSON.parse(row.json) as ChatOutboxRow);
  return {
    accountId,
    persistent: true,
    transact: (f) =>
      serial(async () => {
        await db.execAsync("BEGIN IMMEDIATE");
        try {
          const result = await f({
            get: async (id) =>
              parse(
                await db.getFirstAsync<{ json: string }>(
                  "SELECT json FROM rows WHERE client_message_id = ?",
                  id,
                ),
              ),
            put: async (row) =>
              void (await db.runAsync(
                "INSERT OR REPLACE INTO rows (client_message_id, json) VALUES (?, ?)",
                row.clientMessageId,
                JSON.stringify(row),
              )),
            delete: async (id) =>
              void (await db.runAsync("DELETE FROM rows WHERE client_message_id = ?", id)),
          });
          await db.execAsync("COMMIT");
          return result;
        } catch (error) {
          await db.execAsync("ROLLBACK").catch(() => undefined);
          throw error;
        }
      }),
    all: () =>
      serial(async () =>
        (await db.getAllAsync<{ json: string }>("SELECT json FROM rows")).map(
          (row) => JSON.parse(row.json) as ChatOutboxRow,
        ),
      ),
    close: async () => {
      if (closed) return;
      await queue;
      await db.closeAsync();
      closed = true;
    },
  };
}

export function makeSqliteChatOutboxFactory(
  files: ChatOutboxSqliteFiles,
): FwaiChatOutbox.ChatOutboxFactory {
  return {
    open: async (accountId) => FwaiChatOutbox.makeOutboxHandle(await openBackend(files, accountId)),
    destroy: async (accountId) => {
      const name = databaseName(await files.accountKey(accountId));
      if (files.exists(name)) await files.remove(name);
    },
    memory: FwaiChatOutbox.memoryChatOutbox,
  };
}
