import {
  CHAT_BOT_MACHINE_PERMISSIONS,
  CHAT_BOT_PERMISSION_REQUEST_TTL_SECONDS,
  type ChatBot,
  type ChatBotGrant,
  type ChatBotMachineCeiling,
  ChatBotMachineCeiling as ChatBotMachineCeilingSchema,
  type ChatGroupPermission,
  chatBotGrantFromPolicy,
  chatBotGrantRefusal,
  chatBotGrantRequestable,
  chatBotMachineCeilingWith,
  chatBotMachinePermissions,
  chatBotUnconfirmedHighRisk,
  DEFAULT_CHAT_BOT_MACHINE_CEILING,
  FWAI_PERMISSION_IDS,
  type FwaiChatBotAllowOnceInput,
  FwaiChatBotBindError,
  type FwaiChatBotMachineCeilingState,
  type FwaiChatBotSetMachineCeilingInput,
  type FwaiPermissionId,
  fwaiPermissionSpec,
  normalizeChatBotMachineCeiling,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ChatBotStore from "./ChatBotStore.ts";

// fwai: what a group AI may do on this environment (the permissions design §1, §5). The group
// grant comes from the relay with each sync, one per group the AI is in; the machine ceiling is
// kept here, one for every group AI on this environment, and only the owner's own sessions change
// it. Every tool call reads both again: nothing is taken from a delivery.

/** What a bot holds now, worked out from its last synced grant and this environment's ceiling. */
export interface ChatBotEffectivePermissions {
  readonly bot: ChatBot;
  readonly grant: ChatBotGrant;
  /** The group side, as the relay worked it out; the relay checks it again on every call back. */
  readonly chat: ReadonlySet<ChatGroupPermission>;
  /** The machine side: the grant within the ceiling, never a ⛔ permission. */
  readonly fwai: ReadonlySet<FwaiPermissionId>;
  /** The owner's other MCP servers it may use (`fwai.mcp.external`, per server). */
  readonly mcpServers: ReadonlySet<string>;
  readonly runtimeMode: RuntimeMode | null;
  /** 开发 and 所有 may ask for more once asking exists; 普通 never. */
  readonly requestable: boolean;
  /** What its owner denied for a while, each until when: not to be asked for until then. */
  readonly snoozed?: ReadonlyMap<FwaiPermissionId, string>;
}

export class ChatBotGrants extends Context.Service<
  ChatBotGrants,
  {
    /** The ceiling of every group AI here. */
    readonly ceiling: Effect.Effect<FwaiChatBotMachineCeilingState>;
    /**
     * Only the owner's sessions reach this (`access:write`), never a collaborator or an agent;
     * `ChatBotBindings.setMachineCeiling` stops the requests it narrows.
     */
    readonly setCeiling: (
      input: FwaiChatBotSetMachineCeilingInput,
    ) => Effect.Effect<FwaiChatBotMachineCeilingState, FwaiChatBotBindError>;
    /** Why growing the ceiling by `add` would be refused; null when it may. */
    readonly addRefusal: (
      add: ChatBotMachineCeiling,
      confirmHighRisk: ReadonlyArray<FwaiPermissionId> | undefined,
    ) => Effect.Effect<"not_grantable" | "unconfirmed_high_risk" | null>;
    /** The bot's permissions now; undefined for a bot this environment does not hold. */
    readonly effective: (botId: string) => Effect.Effect<ChatBotEffectivePermissions | undefined>;
    /**
     * "Only this once" past the ceiling, from the owner's own session like `setCeiling`: the
     * card's continuations may use these, each once, and nothing is stored (a restart drops it).
     */
    readonly allowOnce: (
      input: FwaiChatBotAllowOnceInput,
    ) => Effect.Effect<void, FwaiChatBotBindError>;
    /**
     * What the owner allowed once past the ceiling that this continuation may use: bound to the
     * first open continuation of each asking delivery, so a relay replaying the card gets none.
     */
    readonly onceAllowed: (
      delivery: Pick<ChatBotStore.StoredDelivery, "deliveryId" | "botId" | "state" | "envelope">,
    ) => Effect.Effect<ReadonlySet<FwaiPermissionId>>;
  }
>()("t3/chatBot/ChatBotGrants") {}

/** The grant a synced bot holds; an older relay sends none, so its policy's is used. */
export const grantOfBot = (bot: ChatBot): ChatBotGrant =>
  bot.grant ?? chatBotGrantFromPolicy(bot.policy);

/** A grant's permissions: the group side as given, the machine side within `ceiling`. */
export const permissionsOf = (
  grant: ChatBotGrant,
  groupPermissions: ReadonlyArray<ChatGroupPermission>,
  ceiling: ChatBotMachineCeiling,
): Omit<ChatBotEffectivePermissions, "bot"> => {
  const machine = chatBotMachinePermissions(grant, ceiling);
  return {
    grant,
    chat: new Set(groupPermissions),
    fwai: machine.fwai,
    mcpServers: machine.mcpServers,
    runtimeMode: grant.runtimeMode,
    requestable: chatBotGrantRequestable(grant),
  };
};

/** The bot's snoozes still running at `now`, as the relay's last sync gave them. */
const snoozedOf = (bot: ChatBot, now: number): ReadonlyMap<FwaiPermissionId, string> =>
  new Map(
    Object.entries(bot.permissionSnoozes ?? {}).filter(
      (entry): entry is [FwaiPermissionId, string] =>
        (FWAI_PERMISSION_IDS as ReadonlyArray<string>).includes(entry[0]) &&
        Date.parse(entry[1]) > now,
    ),
  );

export const effectiveOf = (
  bot: ChatBot,
  ceiling: ChatBotMachineCeiling,
): ChatBotEffectivePermissions => {
  const grant = grantOfBot(bot);
  // An older relay works out no group side: the grant's, which the relay checks anyway.
  return { bot, ...permissionsOf(grant, bot.groupPermissions ?? grant.chat, ceiling) };
};

/** Why a ceiling cannot replace `current`: a ⛔ permission, or ★ ones added unconfirmed. */
const ceilingRefusal = (
  current: ChatBotMachineCeiling,
  next: ChatBotMachineCeiling,
  confirmHighRisk: ReadonlyArray<FwaiPermissionId> | undefined,
): "not_grantable" | "unconfirmed_high_risk" | null => {
  if (chatBotGrantRefusal({ chat: [], fwai: next.fwai }) !== null) return "not_grantable";
  return chatBotUnconfirmedHighRisk(
    { chat: [], ...current },
    { chat: [], ...next },
    confirmHighRisk,
  ).length > 0
    ? "unconfirmed_high_risk"
    : null;
};

const ONCE_ALLOWANCES_MAX = 200;
/** A continuation that used an allowance keeps it this long at most, its delivery ending first. */
const ONCE_ALLOWANCE_USED_MS = 24 * 60 * 60 * 1000;
const NOTHING_ONCE: ReadonlySet<FwaiPermissionId> = new Set();

interface OnceAllowance {
  readonly fwai: ReadonlySet<FwaiPermissionId>;
  /** Unused by then, it is gone. */
  readonly expiresAt: number;
  /** Each asking delivery and the one continuation that used it; null while none has. */
  readonly uses: Map<string, { readonly deliveryId: string; readonly at: number } | null>;
}

const sameCeiling = (a: ChatBotMachineCeiling, b: ChatBotMachineCeiling) =>
  a.fwai.length === b.fwai.length &&
  a.mcpServers.length === b.mcpServers.length &&
  a.fwai.every((id) => b.fwai.includes(id)) &&
  a.mcpServers.every((name) => b.mcpServers.includes(name));

/** The one ceiling row; undefined while the default applies. */
export interface CeilingStore {
  readonly read: Effect.Effect<ChatBotMachineCeiling | undefined>;
  /** Undefined deletes the row. */
  readonly write: (ceiling: ChatBotMachineCeiling | undefined) => Effect.Effect<void>;
}

// Read whatever the permission ids are now: one dropped from the catalog since is left out, so the
// rest of a lowered ceiling never falls back to the wider default.
const StoredCeiling = Schema.Struct({
  fwai: Schema.Array(Schema.String),
  mcpServers: Schema.Array(Schema.String),
});
const decodeStored = Schema.decodeUnknownOption(Schema.fromJsonString(StoredCeiling));
const decodeCeiling = (json: string): Option.Option<ChatBotMachineCeiling> =>
  Option.map(decodeStored(json), (stored) =>
    normalizeChatBotMachineCeiling({
      fwai: stored.fwai.filter((id): id is FwaiPermissionId =>
        (FWAI_PERMISSION_IDS as ReadonlyArray<string>).includes(id),
      ),
      mcpServers: stored.mcpServers,
    }),
  );
const encodeCeiling = Schema.encodeSync(Schema.fromJsonString(ChatBotMachineCeilingSchema));

/** Over any ceiling store; `layer` and `layerMemory` are this over SQLite and memory. */
export const make = Effect.fn("ChatBotGrants.make")(function* (stored: CeilingStore) {
  const store = yield* ChatBotStore.ChatBotStore;
  // Read, refusal check and write as one, so a concurrent add cannot regain what a lower removed.
  const ceilingWrites = yield* Semaphore.make(1);
  const ceilingNow = stored.read.pipe(
    Effect.map((ceiling) => ceiling ?? DEFAULT_CHAT_BOT_MACHINE_CEILING),
  );
  // A removed or invalid bot holds nothing here.
  const botOf = (botId: string) =>
    store.bots.pipe(
      Effect.map((bots) =>
        bots.find(
          (bot) => bot.id === botId && bot.status !== "removed" && bot.status !== "invalid",
        ),
      ),
    );

  const allowances = new Map<string, OnceAllowance>();
  const allowanceKey = (botId: string, requestId: string) => `${botId}\n${requestId}`;
  const sweepAllowances = (now: number) => {
    for (const [key, allowance] of allowances) {
      for (const [of, use] of allowance.uses) {
        if (use === null ? now > allowance.expiresAt : now > use.at + ONCE_ALLOWANCE_USED_MS) {
          allowance.uses.delete(of);
        }
      }
      if (allowance.uses.size === 0) allowances.delete(key);
    }
  };

  const setCeilingNow = Effect.fnUntraced(function* (input: FwaiChatBotSetMachineCeilingInput) {
    const row = yield* stored.read;
    const current = row ?? DEFAULT_CHAT_BOT_MACHINE_CEILING;
    const next =
      input.add === true
        ? chatBotMachineCeilingWith(current, input.ceiling)
        : normalizeChatBotMachineCeiling(input.ceiling);
    const refused = ceilingRefusal(current, next, input.confirmHighRisk);
    if (refused !== null) return yield* new FwaiChatBotBindError({ reason: refused });
    // Exactly the default is the default again, so a later default reaches this environment too.
    if (sameCeiling(next, DEFAULT_CHAT_BOT_MACHINE_CEILING)) {
      if (row !== undefined) yield* stored.write(undefined);
      return { ceiling: DEFAULT_CHAT_BOT_MACHINE_CEILING, isDefault: true };
    }
    // Adding what it holds already changes nothing, the default staying the default.
    if (input.add === true && sameCeiling(current, next)) {
      return { ceiling: current, isDefault: row === undefined };
    }
    yield* stored.write(next);
    return { ceiling: next, isDefault: false };
  });

  return ChatBotGrants.of({
    ceiling: stored.read.pipe(
      Effect.map((ceiling) => ({
        ceiling: ceiling ?? DEFAULT_CHAT_BOT_MACHINE_CEILING,
        isDefault: ceiling === undefined,
      })),
    ),
    setCeiling: Effect.fn("ChatBotGrants.setCeiling")(function* (input) {
      return yield* ceilingWrites.withPermits(1)(setCeilingNow(input));
    }),
    addRefusal: Effect.fn("ChatBotGrants.addRefusal")(function* (add, confirmHighRisk) {
      const current = yield* ceilingNow;
      return ceilingRefusal(current, chatBotMachineCeilingWith(current, add), confirmHighRisk);
    }),
    effective: Effect.fn("ChatBotGrants.effective")(function* (botId) {
      const bot = yield* botOf(botId);
      if (bot === undefined) return undefined;
      const snoozed = snoozedOf(bot, yield* Clock.currentTimeMillis);
      return { ...effectiveOf(bot, yield* ceilingNow), ...(snoozed.size > 0 ? { snoozed } : {}) };
    }),
    allowOnce: Effect.fn("ChatBotGrants.allowOnce")(function* (input) {
      const machine = CHAT_BOT_MACHINE_PERMISSIONS as ReadonlyArray<string>;
      if (!input.fwai.every((id) => machine.includes(id))) {
        return yield* new FwaiChatBotBindError({ reason: "not_grantable" });
      }
      const confirmed = input.confirmHighRisk ?? [];
      if (
        input.fwai.some((id) => fwaiPermissionSpec(id).high === true && !confirmed.includes(id))
      ) {
        return yield* new FwaiChatBotBindError({ reason: "unconfirmed_high_risk" });
      }
      if ((yield* botOf(input.botId)) === undefined) {
        return yield* new FwaiChatBotBindError({ reason: "bot_not_found" });
      }
      const now = yield* Clock.currentTimeMillis;
      sweepAllowances(now);
      const key = allowanceKey(input.botId, input.requestId);
      const before = allowances.get(key);
      allowances.delete(key);
      const latest = now + CHAT_BOT_PERMISSION_REQUEST_TTL_SECONDS * 1000;
      const asked = Date.parse(input.expiresAt);
      // A retry replaces what the owner allows; an unreadable expiry gets the longest one.
      allowances.set(key, {
        fwai: new Set(input.fwai),
        expiresAt: Number.isFinite(asked) ? Math.min(asked, latest) : latest,
        uses: new Map(input.deliveryIds.map((id) => [id, before?.uses.get(id) ?? null])),
      });
      while (allowances.size > ONCE_ALLOWANCES_MAX) {
        const oldest = allowances.keys().next().value;
        if (oldest === undefined) break;
        allowances.delete(oldest);
      }
    }),
    onceAllowed: Effect.fn("ChatBotGrants.onceAllowed")(function* (delivery) {
      const continuation = delivery.envelope.continuation;
      if (continuation === undefined || continuation.outcome === "denied") return NOTHING_ONCE;
      const key = allowanceKey(delivery.botId, continuation.requestId);
      const allowance = allowances.get(key);
      if (allowance === undefined || !allowance.uses.has(continuation.ofDeliveryId)) {
        return NOTHING_ONCE;
      }
      const use = allowance.uses.get(continuation.ofDeliveryId) ?? null;
      const now = yield* Clock.currentTimeMillis;
      // Its delivery ended: the allowance ends with it.
      if (!ChatBotStore.OPEN_STATES.includes(delivery.state)) {
        if (use?.deliveryId === delivery.deliveryId) {
          allowance.uses.delete(continuation.ofDeliveryId);
          if (allowance.uses.size === 0) allowances.delete(key);
        }
        return NOTHING_ONCE;
      }
      if (use === null) {
        if (now > allowance.expiresAt) return NOTHING_ONCE;
        allowance.uses.set(continuation.ofDeliveryId, { deliveryId: delivery.deliveryId, at: now });
      } else if (use.deliveryId !== delivery.deliveryId || now > use.at + ONCE_ALLOWANCE_USED_MS) {
        return NOTHING_ONCE;
      }
      return allowance.fwai;
    }),
  });
});

export const layer = Layer.effect(
  ChatBotGrants,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* make({
      read: sql<{ readonly ceiling_json: string }>`
        SELECT ceiling_json FROM fwai_chat_bot_machine_ceiling WHERE id = 1
      `.pipe(
        Effect.map((rows) =>
          rows[0] === undefined
            ? undefined
            : Option.getOrUndefined(decodeCeiling(rows[0].ceiling_json)),
        ),
        Effect.orDie,
      ),
      write: Effect.fn("ChatBotGrants.writeCeiling")(function* (ceiling) {
        if (ceiling === undefined) {
          return yield* sql`DELETE FROM fwai_chat_bot_machine_ceiling WHERE id = 1`.pipe(
            Effect.asVoid,
            Effect.orDie,
          );
        }
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT INTO fwai_chat_bot_machine_ceiling (id, ceiling_json, updated_at)
          VALUES (1, ${encodeCeiling(ceiling)}, ${now})
          ON CONFLICT (id) DO UPDATE SET ceiling_json = excluded.ceiling_json, updated_at = excluded.updated_at
        `.pipe(Effect.orDie);
      }),
    });
  }),
);

export const layerMemory = Layer.effect(
  ChatBotGrants,
  Effect.suspend(() => {
    let row: ChatBotMachineCeiling | undefined;
    return make({
      read: Effect.sync(() => row),
      write: (ceiling) => Effect.sync(() => void (row = ceiling)),
    });
  }),
);
