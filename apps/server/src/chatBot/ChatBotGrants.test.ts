import { assert, it } from "@effect/vitest";
import {
  type ChatBot,
  type ChatBotMachineCeiling,
  chatBotPresetGrant,
  DEFAULT_CHAT_BOT_MACHINE_CEILING,
  DEFAULT_CHAT_BOT_POLICY,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import MachineCeiling from "../persistence/fwai/Migrations/023_ChatBotMachineCeiling.ts";
import * as ChatBotGrants from "./ChatBotGrants.ts";
import * as ChatBotStore from "./ChatBotStore.ts";

const owner = chatBotPresetGrant("owner");
const bot: ChatBot = {
  id: "bot-1",
  conversationId: "group-1",
  name: "Helper",
  ownerUserId: "owner",
  ownerUsername: "owner",
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-bot"),
  status: "active",
  pausedReason: null,
  policy: DEFAULT_CHAT_BOT_POLICY,
  createdSeq: 1,
  lastReplySeq: null,
  createdAt: "2026-12-23T00:00:00.000Z",
  grant: { ...owner, mcpServers: ["linear"] },
  groupPermissions: ["chat.messages.read", "chat.messages.send"],
};

const layer = ChatBotGrants.layerMemory.pipe(Layer.provideMerge(ChatBotStore.layerMemory));

it.effect("the ceiling bounds what the relay grants, and only grows ★ by ★ confirmed", () =>
  Effect.gen(function* () {
    const store = yield* ChatBotStore.ChatBotStore;
    const grants = yield* ChatBotGrants.ChatBotGrants;
    yield* store.replaceBots([bot]);
    assert.isTrue((yield* grants.ceiling).isDefault);
    // The default holds every machine permission a bot may ask for, but no MCP server.
    const before = (yield* grants.effective("bot-1"))!;
    assert.deepStrictEqual([...before.fwai].sort(), [...DEFAULT_CHAT_BOT_MACHINE_CEILING.fwai]);
    assert.strictEqual(before.mcpServers.size, 0);
    assert.deepStrictEqual([...before.chat], ["chat.messages.read", "chat.messages.send"]);

    const servers = { fwai: [], mcpServers: ["linear"] };
    const unconfirmed = yield* grants.setCeiling({ ceiling: servers, add: true }).pipe(Effect.flip);
    assert.strictEqual(unconfirmed.reason, "unconfirmed_high_risk");
    const never = yield* grants
      .setCeiling({ ceiling: { fwai: ["fwai.settings.security"], mcpServers: [] }, add: true })
      .pipe(Effect.flip);
    assert.strictEqual(never.reason, "not_grantable");
    const set = yield* grants.setCeiling({
      ceiling: servers,
      add: true,
      confirmHighRisk: ["fwai.mcp.external"],
    });
    assert.isFalse(set.isDefault);
    assert.deepStrictEqual(set.ceiling.fwai, DEFAULT_CHAT_BOT_MACHINE_CEILING.fwai);
    assert.deepStrictEqual([...(yield* grants.effective("bot-1"))!.mcpServers], ["linear"]);
  }).pipe(Effect.provide(layer)),
);

it.effect("lowering the ceiling keeps the grant, and raising it again restores it", () =>
  Effect.gen(function* () {
    const store = yield* ChatBotStore.ChatBotStore;
    const grants = yield* ChatBotGrants.ChatBotGrants;
    const other: ChatBot = { ...bot, id: "bot-2", threadId: ThreadId.make("thread-other") };
    yield* store.replaceBots([bot, other]);
    // Narrowing needs no confirmation, and binds every group AI here.
    yield* grants.setCeiling({ ceiling: { fwai: ["fwai.issues.read"], mcpServers: [] } });
    for (const botId of ["bot-1", "bot-2"]) {
      const held = (yield* grants.effective(botId))!;
      assert.deepStrictEqual([...held.fwai], ["fwai.issues.read"]);
      assert.include(held.grant.fwai, "fwai.pulls.merge");
    }
    yield* grants.setCeiling({
      ceiling: { fwai: ["fwai.pulls.merge"], mcpServers: [] },
      add: true,
      confirmHighRisk: ["fwai.pulls.merge"],
    });
    assert.deepStrictEqual([...(yield* grants.effective("bot-1"))!.fwai].sort(), [
      "fwai.issues.read",
      "fwai.pulls.merge",
    ]);
  }).pipe(Effect.provide(layer)),
);

it.effect("a lower racing an approval's add never regains what it removed", () =>
  Effect.gen(function* () {
    let row: ChatBotMachineCeiling | undefined;
    // Each read yields, so without one write at a time both would read the old ceiling.
    const grants = yield* ChatBotGrants.make({
      read: Effect.sync(() => row).pipe(Effect.tap(() => Effect.yieldNow)),
      write: (ceiling) => Effect.sync(() => void (row = ceiling)),
    });
    assert.include(DEFAULT_CHAT_BOT_MACHINE_CEILING.fwai, "fwai.pulls.merge");
    const without = DEFAULT_CHAT_BOT_MACHINE_CEILING.fwai.filter((id) => id !== "fwai.pulls.read");
    yield* grants.setCeiling({ ceiling: { fwai: without, mcpServers: [] } });
    // The add alone would make it the default again, fwai.pulls.merge with it.
    yield* Effect.all(
      [
        grants.setCeiling({ ceiling: { fwai: ["fwai.issues.read"], mcpServers: [] } }),
        grants.setCeiling({
          ceiling: { fwai: ["fwai.pulls.read"], mcpServers: [] },
          add: true,
        }),
      ],
      { concurrency: "unbounded" },
    );
    const now = yield* grants.ceiling;
    assert.isFalse(now.isDefault);
    assert.notInclude(now.ceiling.fwai, "fwai.pulls.merge");
    assert.include(now.ceiling.fwai, "fwai.issues.read");
  }).pipe(Effect.provide(ChatBotStore.layerMemory)),
);

it.effect("a relay grant past the stored ceiling is not honoured", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* MachineCeiling;
    const grants = yield* ChatBotGrants.ChatBotGrants;
    const store = yield* ChatBotStore.ChatBotStore;
    // A tampered relay grants everything; the owner's ceiling here holds one permission, and an
    // id since dropped from the catalog never widens it back to the default.
    yield* store.replaceBots([bot]);
    yield* sql`INSERT INTO fwai_chat_bot_machine_ceiling (id, ceiling_json, updated_at)
      VALUES (1, ${JSON.stringify({ fwai: ["fwai.issues.read", "fwai.gone"], mcpServers: [] })},
        '2026-12-23T00:00:00.000Z')`;
    const held = (yield* grants.effective("bot-1"))!;
    assert.deepStrictEqual([...held.fwai], ["fwai.issues.read"]);
    assert.strictEqual(held.mcpServers.size, 0);
    assert.isFalse((yield* grants.ceiling).isDefault);
  }).pipe(
    Effect.provide(
      ChatBotGrants.layer.pipe(
        Layer.provideMerge(ChatBotStore.layerMemory),
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      ),
    ),
  ),
);

it.effect("a write that leaves exactly the default deletes the stored ceiling", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* MachineCeiling;
    const grants = yield* ChatBotGrants.ChatBotGrants;
    const [removed, ...rest] = DEFAULT_CHAT_BOT_MACHINE_CEILING.fwai;
    yield* grants.setCeiling({ ceiling: { fwai: rest, mcpServers: [] } });
    assert.isFalse((yield* grants.ceiling).isDefault);
    // An approval adds the one item back: the environment follows the default again.
    const added = yield* grants.setCeiling({
      ceiling: { fwai: [removed!], mcpServers: [] },
      add: true,
      confirmHighRisk: [removed!],
    });
    assert.isTrue(added.isDefault);
    assert.isTrue((yield* grants.ceiling).isDefault);
    const rows = yield* sql`SELECT id FROM fwai_chat_bot_machine_ceiling`;
    assert.strictEqual(rows.length, 0);
    yield* grants.setCeiling({ ceiling: { fwai: rest, mcpServers: [] } });
    const reset = yield* grants.setCeiling({
      ceiling: DEFAULT_CHAT_BOT_MACHINE_CEILING,
      confirmHighRisk: [removed!],
    });
    assert.isTrue(reset.isDefault);
    assert.strictEqual((yield* sql`SELECT id FROM fwai_chat_bot_machine_ceiling`).length, 0);
  }).pipe(
    Effect.provide(
      ChatBotGrants.layer.pipe(
        Layer.provideMerge(ChatBotStore.layerMemory),
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      ),
    ),
  ),
);

it.effect("a bot holds its owner's running snoozes, not the ones that ran out", () =>
  Effect.gen(function* () {
    const store = yield* ChatBotStore.ChatBotStore;
    const grants = yield* ChatBotGrants.ChatBotGrants;
    yield* TestClock.setTime(Date.parse("2027-01-01T00:00:00.000Z"));
    yield* store.replaceBots([
      {
        ...bot,
        permissionSnoozes: {
          "fwai.pulls.merge": "2027-01-22T00:00:00.000Z",
          "fwai.issues.read": "2026-12-01T00:00:00.000Z",
          "fwai.gone": "2027-01-22T00:00:00.000Z",
        },
      },
    ]);
    const held = (yield* grants.effective("bot-1"))!;
    assert.deepStrictEqual(
      [...(held.snoozed ?? [])],
      [["fwai.pulls.merge", "2027-01-22T00:00:00.000Z"]],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("adding what the ceiling holds already writes nothing", () =>
  Effect.gen(function* () {
    const grants = yield* ChatBotGrants.ChatBotGrants;
    const same = yield* grants.setCeiling({
      ceiling: { fwai: ["fwai.issues.read"], mcpServers: [] },
      add: true,
    });
    assert.isTrue(same.isDefault);
    assert.isTrue((yield* grants.ceiling).isDefault);
  }).pipe(Effect.provide(layer)),
);

const continuationOf = (
  deliveryId: string,
  ofDeliveryId: string,
  state: ChatBotStore.ChatBotLocalState = "running",
) => ({
  deliveryId,
  botId: "bot-1",
  state,
  envelope: {
    continuation: {
      requestId: "card-1",
      ofDeliveryId,
      grantedOnce: ["fwai.secrets.list" as const],
      grantedAlways: [],
      afterSeq: null,
    },
  } as unknown as ChatBotStore.StoredDelivery["envelope"],
});

it.effect("allowing once past the ceiling holds for one continuation of each asking request", () =>
  Effect.gen(function* () {
    const store = yield* ChatBotStore.ChatBotStore;
    const grants = yield* ChatBotGrants.ChatBotGrants;
    yield* store.replaceBots([bot]);
    const input = {
      botId: "bot-1",
      requestId: "card-1",
      deliveryIds: ["delivery-0"],
      fwai: ["fwai.projects.read" as const],
      expiresAt: "2999-01-01T00:00:00.000Z",
    };
    // Nothing the relay says counts before the owner allowed it here.
    assert.strictEqual((yield* grants.onceAllowed(continuationOf("c-1", "delivery-0"))).size, 0);
    // ⛔ ones never, ★ ones only confirmed, and only for a bot this environment holds.
    const never = yield* grants
      .allowOnce({ ...input, fwai: ["fwai.settings.security"] })
      .pipe(Effect.flip);
    assert.strictEqual(never.reason, "not_grantable");
    const high = yield* grants
      .allowOnce({ ...input, fwai: ["fwai.secrets.list"] })
      .pipe(Effect.flip);
    assert.strictEqual(high.reason, "unconfirmed_high_risk");
    const stranger = yield* grants.allowOnce({ ...input, botId: "bot-9" }).pipe(Effect.flip);
    assert.strictEqual(stranger.reason, "bot_not_found");

    yield* grants.allowOnce(input);
    assert.deepStrictEqual(
      [...(yield* grants.onceAllowed(continuationOf("c-1", "delivery-0")))],
      ["fwai.projects.read"],
    );
    // Its later calls hold it too; a second continuation or another request replayed get none.
    assert.strictEqual((yield* grants.onceAllowed(continuationOf("c-1", "delivery-0"))).size, 1);
    assert.strictEqual((yield* grants.onceAllowed(continuationOf("c-2", "delivery-0"))).size, 0);
    assert.strictEqual((yield* grants.onceAllowed(continuationOf("c-3", "delivery-7"))).size, 0);
    // Ended, it is gone, for that delivery and any after it.
    assert.strictEqual(
      (yield* grants.onceAllowed(continuationOf("c-1", "delivery-0", "done"))).size,
      0,
    );
    assert.strictEqual((yield* grants.onceAllowed(continuationOf("c-1", "delivery-0"))).size, 0);
    assert.strictEqual((yield* grants.onceAllowed(continuationOf("c-4", "delivery-0"))).size, 0);
    // The ceiling was never touched.
    assert.isTrue((yield* grants.ceiling).isDefault);
  }).pipe(Effect.provide(layer)),
);

it.effect("an allowance unused when its card expires is gone", () =>
  Effect.gen(function* () {
    const store = yield* ChatBotStore.ChatBotStore;
    const grants = yield* ChatBotGrants.ChatBotGrants;
    yield* store.replaceBots([bot]);
    yield* grants.allowOnce({
      botId: "bot-1",
      requestId: "card-1",
      deliveryIds: ["delivery-0"],
      fwai: ["fwai.projects.read"],
      expiresAt: "1970-01-01T01:00:00.000Z",
    });
    yield* TestClock.adjust("2 hours");
    assert.strictEqual((yield* grants.onceAllowed(continuationOf("c-1", "delivery-0"))).size, 0);
  }).pipe(Effect.provide(layer)),
);

it.effect("an unreadable expiry still ends, and a retry replaces what was allowed", () =>
  Effect.gen(function* () {
    const store = yield* ChatBotStore.ChatBotStore;
    const grants = yield* ChatBotGrants.ChatBotGrants;
    yield* store.replaceBots([bot]);
    const input = {
      botId: "bot-1",
      requestId: "card-1",
      deliveryIds: ["delivery-0"],
      fwai: ["fwai.projects.read" as const, "fwai.issues.read" as const],
      expiresAt: "not a time",
    };
    yield* grants.allowOnce(input);
    yield* grants.allowOnce({ ...input, fwai: ["fwai.issues.read"] });
    assert.deepStrictEqual(
      [...(yield* grants.onceAllowed(continuationOf("c-1", "delivery-0")))],
      ["fwai.issues.read"],
    );
    yield* grants.allowOnce({ ...input, requestId: "card-2" });
    yield* TestClock.adjust("2 hours");
    assert.strictEqual(
      (yield* grants.onceAllowed({
        ...continuationOf("c-9", "delivery-0"),
        envelope: {
          continuation: {
            ...continuationOf("c-9", "delivery-0").envelope.continuation!,
            requestId: "card-2",
          },
        } as unknown as ChatBotStore.StoredDelivery["envelope"],
      })).size,
      0,
    );
  }).pipe(Effect.provide(layer)),
);
