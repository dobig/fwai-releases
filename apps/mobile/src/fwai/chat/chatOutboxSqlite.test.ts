import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { FwaiChatOutbox } from "@t3tools/client-runtime/state/chat";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { makeSqliteChatOutboxFactory, type ChatOutboxSqliteDatabase } from "./chatOutboxSqlite";

// fwai: the phone's SQLite outbox of unsent chat messages, its SQL run on real SQLite files as
// expo-sqlite keeps them: rows survive a kill and reopen, a destroy deletes the file, and a setup
// that fails closes what it opened.

const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-chat-outbox-"));
afterAll(() => NodeFS.rmSync(dir, { recursive: true, force: true }));

const disk = { failSetup: 0, closed: 0 };
const openDatabase = async (name: string): Promise<ChatOutboxSqliteDatabase> => {
  const db = new NodeSqlite.DatabaseSync(NodePath.join(dir, name));
  return {
    execAsync: async (source) => {
      if (source.includes("CREATE TABLE") && disk.failSetup > 0) {
        disk.failSetup -= 1;
        throw new Error("database or disk is full");
      }
      db.exec(source);
    },
    runAsync: async (source, ...params) => db.prepare(source).run(...params),
    getFirstAsync: async <T>(source: string, ...params: Array<string>) =>
      (db.prepare(source).get(...params) as T | undefined) ?? null,
    getAllAsync: async <T>(source: string, ...params: Array<string>) =>
      db.prepare(source).all(...params) as Array<T>,
    closeAsync: async () => {
      disk.closed += 1;
      db.close();
    },
  };
};
const factory = makeSqliteChatOutboxFactory({
  accountKey: async (accountId) =>
    NodeCrypto.createHash("sha256").update(accountId).digest("hex").slice(0, 16),
  open: openDatabase,
  exists: (name) => NodeFS.existsSync(NodePath.join(dir, name)),
  remove: async (name) => NodeFS.rmSync(NodePath.join(dir, name)),
});
const files = () => NodeFS.readdirSync(dir).filter((name) => name.endsWith(".db"));

const row = (clientMessageId: string, order: number): FwaiChatOutbox.ChatOutboxRow => ({
  clientMessageId,
  conversationId: "c1",
  body: `body ${clientMessageId}`,
  mentions: [{ kind: "bot", id: "b1" }],
  createdAt: "2026-12-28T10:00:00.000Z",
  order,
  messageId: "00000000-0000-4000-8000-000000000001",
  attemptAt: 1,
  state: "queued",
  maybeSent: false,
});

describe("the phone's SQLite chat outbox", () => {
  it("keeps rows across a kill and reopen, in the order written, until destroyed", async () => {
    const first = await factory.open("usr_me");
    await first.put(row("b", 2));
    await first.put(row("a", 1));
    expect(await first.update("b", (it) => ({ ...it, state: "sent", seq: 3 }))).toMatchObject({
      state: "sent",
      seq: 3,
    });
    expect(await first.update("gone", (it) => it)).toBeUndefined();
    // Killed: nothing closed; the next start opens the same file.
    const reopened = await factory.open("usr_me");
    expect(await reopened.list()).toEqual([row("a", 1), { ...row("b", 2), state: "sent", seq: 3 }]);
    await reopened.remove("a");
    expect((await reopened.list()).map((it) => it.clientMessageId)).toEqual(["b"]);
    await reopened.close();
    await first.close();
    expect(files()).toHaveLength(1);

    await factory.destroy("usr_me");
    expect(files()).toEqual([]);
    const fresh = await factory.open("usr_me");
    expect(await fresh.list()).toEqual([]);
    await fresh.close();
    await factory.destroy("usr_me");
    // Nothing to delete is no error.
    await factory.destroy("usr_me");
  });

  it("a write that fails leaves the row as it was", async () => {
    const outbox = await factory.open("usr_rollback");
    await outbox.put(row("a", 1));
    await expect(
      outbox.update("a", () => {
        throw new Error("no");
      }),
    ).rejects.toThrow("no");
    expect(await outbox.get("a")).toEqual(row("a", 1));
    await outbox.close();
    await factory.destroy("usr_rollback");
  });

  it("closes what it opened when it cannot be set up", async () => {
    const before = disk.closed;
    disk.failSetup = 1;
    await expect(factory.open("usr_full")).rejects.toThrow("disk is full");
    expect(disk.closed).toBe(before + 1);
    await factory.destroy("usr_full");
    const again = await factory.open("usr_full");
    expect(await again.list()).toEqual([]);
    await again.close();
    await factory.destroy("usr_full");
  });
});
