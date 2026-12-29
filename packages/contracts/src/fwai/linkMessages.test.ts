import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { LINK_ACTIVITY_PER_MEMBER, LINK_MAX_MEMBERS } from "./linkGroups.ts";
import {
  LINK_MESSAGE_TYPES,
  LINK_MESSAGES_FEATURE,
  LinkActivityMessage,
  LinkAnswerMessage,
  LinkCancelMessage,
  LinkMembershipMessage,
  LinkResultMessage,
  LinkStatusMessage,
  LinkTaskFields,
  LinkTaskMessage,
  LinkViewMessage,
  linkActivityKey,
  linkMembershipKey,
  linkTargetKey,
  linkTaskKey,
} from "./linkMessages.ts";
import { RELAY_LINK_TEXT_MAX_LENGTH, RelayLinkEnvelopeBody } from "./relayLinks.ts";
import {
  RELAY_MESSAGES_MAX_BODY_BYTES,
  RelayMessage,
  type RelayMessageTypeDefinition,
  relayMessageJsonBytes,
} from "./relayMessages.ts";
import { relayMessageKey } from "./relayMessageKeys.ts";
import { shareThreadKey } from "./shareMessages.ts";

const cjk = (length: number) => "链".repeat(length);
const id = (prefix: string, length = 256) => prefix.padEnd(length, "x");
const codecs = new Map(
  LINK_MESSAGE_TYPES.map((definition) => [
    definition.type,
    {
      decode: Schema.decodeUnknownExit(definition.body),
      encode: Schema.encodeUnknownSync(definition.body),
    },
  ]),
);
const codec = (definition: { readonly type: string }) => codecs.get(definition.type)!;
const decode = (definition: { readonly type: string }, body: unknown) =>
  codec(definition).decode(body);
const decoded = (definition: { readonly type: string }, body: unknown): unknown => {
  const exit = decode(definition, body);
  if (Exit.isFailure(exit)) throw new Error(`${definition.type}: ${String(exit.cause)}`);
  return exit.value;
};
const encoded = (definition: { readonly type: string }, body: unknown) =>
  codec(definition).encode(decoded(definition, body));
const decodeEnvelopeBody = Schema.decodeUnknownSync(RelayLinkEnvelopeBody);
const decodeTaskFields = Schema.decodeUnknownSync(LinkTaskFields);
const isRelayMessage = Schema.is(RelayMessage);

const DAY = 86_400;
const ref = (name: string, length?: number) => ({
  environmentId: id(`env-${name}`, length),
  threadId: id(`thread-${name}`, length),
});
const base = { linkId: "link-1", sender: ref("a", 8), target: ref("b", 8) };
const task = {
  taskId: "task-1",
  chainId: "chain-1",
  hop: 1,
  parentTaskId: null,
  text: "do it",
  sender: { threadTitle: "t", projectTitle: "p", purpose: "" },
  requesterRuntimeMode: "auto",
};

/** Smallest valid body of each type: no optional field. */
const minimal: Record<string, unknown> = {
  "link.view": { ...base, view: null, version: 3 },
  "link.membership": { ...base, held: true, version: 3 },
  "link.task": { ...base, task },
  "link.cancel": { ...base, taskId: "task-1", stoppedBy: "" },
  "link.answer": { ...base, taskId: "task-1", accepted: true },
  "link.status": { ...base, taskId: "task-1", state: "running" },
  "link.result": { ...base, taskId: "task-1", outcome: "completed", text: "" },
  "link.activity": { ...base, entries: [] },
};

const maxBase = {
  linkId: id("link"),
  sender: ref("a"),
  target: ref("b"),
  relay: {
    relation: "shared",
    actingOrganization: {
      id: id("org"),
      role: "member",
      projectIds: Array.from({ length: 50 }, (_, index) => id(`project-${index}`, 64)),
      allowExternalSharing: true,
    },
    senderPublicKey: "k".repeat(2048),
  },
};
const maxView = {
  linkName: cjk(80),
  status: "active",
  members: Array.from({ length: LINK_MAX_MEMBERS }, (_, index) => ({
    ...ref(`member-${index}`),
    purpose: cjk(300),
    title: cjk(512),
    owner: cjk(191),
  })),
  version: Number.MAX_SAFE_INTEGER,
};
const maxTask = {
  taskId: id("task"),
  chainId: id("chain"),
  hop: 3,
  parentTaskId: id("parent"),
  text: cjk(RELAY_LINK_TEXT_MAX_LENGTH),
  // The sender's titles have no limit of their own; these are the longest the app writes.
  sender: {
    threadTitle: cjk(512),
    projectTitle: cjk(512),
    purpose: cjk(300),
    remote: { environmentId: id("env"), accountId: id("acct"), owner: cjk(191) },
  },
  requesterRuntimeMode: "approval-required",
};

/** Every field at its limit. */
const largest: Record<string, unknown> = {
  "link.view": {
    ...maxBase,
    view: maxView,
    version: maxView.version,
    reason: "thread-archived",
  },
  "link.membership": { ...maxBase, held: false, version: 1, reason: "share-ended" },
  "link.task": { ...maxBase, task: maxTask, view: maxView },
  "link.cancel": { ...maxBase, taskId: id("task"), stoppedBy: cjk(200) },
  "link.answer": {
    ...maxBase,
    taskId: id("task"),
    accepted: false,
    code: "chain_stopped",
    message: cjk(500),
    requiresApproval: true,
  },
  "link.status": { ...maxBase, taskId: id("task"), state: "waiting_for_owner_approval" },
  "link.result": {
    ...maxBase,
    taskId: id("task"),
    outcome: "interrupted",
    text: cjk(RELAY_LINK_TEXT_MAX_LENGTH),
    stoppedBy: cjk(200),
  },
  "link.activity": {
    ...maxBase,
    entries: Array.from({ length: LINK_ACTIVITY_PER_MEMBER }, (_, index) => ({
      id: id(`entry-${index}`, 300),
      askedBy: cjk(200),
      summary: cjk(160),
      outcome: "completed",
      at: "2026-12-28T00:00:00.000Z",
    })),
  },
};

describe("link message types", () => {
  it("defines each type as the design table has it", () => {
    const row = (definition: RelayMessageTypeDefinition) => [
      definition.type,
      definition.latest,
      definition.maxTtlSeconds,
      definition.feature,
    ];
    const latest = (type: string) => [type, true, undefined, LINK_MESSAGES_FEATURE];
    const event = (type: string, ttl: number) => [type, false, ttl, LINK_MESSAGES_FEATURE];
    expect(LINK_MESSAGE_TYPES.map(row)).toEqual([
      latest("link.view"),
      latest("link.membership"),
      event("link.task", 600),
      event("link.cancel", 7 * DAY),
      event("link.answer", DAY),
      latest("link.status"),
      event("link.result", 7 * DAY),
      latest("link.activity"),
    ]);
    expect(LINK_MESSAGE_TYPES).toEqual([
      LinkViewMessage,
      LinkMembershipMessage,
      LinkTaskMessage,
      LinkCancelMessage,
      LinkAnswerMessage,
      LinkStatusMessage,
      LinkResultMessage,
      LinkActivityMessage,
    ]);
  });

  it("keeps every body under the channel's limit with each field at its limit", () => {
    expect(Object.keys(largest).toSorted()).toEqual(
      LINK_MESSAGE_TYPES.map((t) => t.type).toSorted(),
    );
    for (const definition of LINK_MESSAGE_TYPES) {
      const bytes = relayMessageJsonBytes(encoded(definition, largest[definition.type]));
      expect(bytes, definition.type).toBeLessThan(RELAY_MESSAGES_MAX_BODY_BYTES);
    }
    // The 32,000-character text is what the limit is about.
    expect(relayMessageJsonBytes(largest["link.task"])).toBeGreaterThan(96_000);
  });

  it("decodes bodies without optional fields and drops fields it does not know", () => {
    for (const definition of LINK_MESSAGE_TYPES) {
      const body = minimal[definition.type] as Record<string, unknown>;
      expect(decoded(definition, { ...body, addedLater: { x: 1 } }), definition.type).toEqual(body);
    }
  });

  it("takes the old task envelope's fields unchanged", () => {
    const envelope = decodeEnvelopeBody({ kind: "task", ...maxTask });
    const { kind: _kind, ...fields } = envelope;
    expect(decodeTaskFields(fields)).toEqual(fields);
  });

  it("refuses a view whose version disagrees with the message's", () => {
    const view = { linkName: "group", status: "active", members: [], version: 4 };
    expect(Exit.isSuccess(decode(LinkViewMessage, { ...base, view, version: 4 }))).toBe(true);
    expect(Exit.isSuccess(decode(LinkViewMessage, { ...base, view, version: 5 }))).toBe(false);
  });

  it("refuses an over-long text and a task with no text", () => {
    const definition = LinkTaskMessage;
    const tooLong = { ...base, task: { ...task, text: cjk(RELAY_LINK_TEXT_MAX_LENGTH + 1) } };
    expect(Exit.isSuccess(decode(definition, tooLong))).toBe(false);
    expect(Exit.isSuccess(decode(definition, { ...base, task: { ...task, text: "" } }))).toBe(
      false,
    );
  });
});

describe("link message keys", () => {
  const target = { environmentId: "env-b", threadId: "thread-b" };

  it("builds the keys of the design", () => {
    expect(linkTargetKey({ linkId: "l1", target })).toBe("link:l1:env-b:thread-b");
    expect(linkMembershipKey({ linkId: "l1", threadId: "t1" })).toBe("member:l1:t1");
    expect(linkTaskKey("task-1")).toBe("task:task-1");
    expect(
      linkActivityKey({ linkId: "l1", sender: { environmentId: "env-a", threadId: "t1" }, target }),
    ).toBe("act:l1:t1:env-b:thread-b");
    expect(shareThreadKey("t1")).toBe("share:t1");
  });

  it("never gives two different parts one key, even when a part holds the separator", () => {
    const keys = [
      linkTargetKey({ linkId: "a:b", target: { environmentId: "c", threadId: "d" } }),
      linkTargetKey({ linkId: "a", target: { environmentId: "b:c", threadId: "d" } }),
      linkTargetKey({ linkId: "a", target: { environmentId: "b", threadId: "c:d" } }),
      linkTargetKey({ linkId: "a%3Ab", target: { environmentId: "c", threadId: "d" } }),
      linkTargetKey({ linkId: "#a", target: { environmentId: "c", threadId: "d" } }),
    ];
    expect(new Set(keys).size).toBe(keys.length);
    expect(() => relayMessageKey("a:b", [])).toThrow();
  });

  it("hashes a key past the channel's limit, so it still fits and still differs", async () => {
    const at = (length: number) =>
      linkTargetKey({ linkId: "l", target: { environmentId: "e", threadId: "t".repeat(length) } });
    const fits = "link:l:e:".length;
    expect(at(1024 - fits)).toHaveLength(1024);
    expect(at(1024 - fits)).not.toContain("#");

    const long = linkTargetKey({
      linkId: "l",
      target: { environmentId: "e", threadId: id("t", 2000) },
    });
    const full = `link:l:e:${id("t", 2000)}`;
    const codeUnits = new Uint8Array(
      new Uint16Array(Array.from(full, (c) => c.charCodeAt(0))).buffer,
    );
    const digest = await crypto.subtle.digest("SHA-256", codeUnits);
    const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0"));
    expect(long).toBe(`link:#${hex.join("")}`);

    const hashed = [
      at(1025 - fits),
      at(1026 - fits),
      linkTargetKey({ linkId: "m", target: { environmentId: "e", threadId: "t".repeat(2000) } }),
      linkTaskKey("x".repeat(2000)),
      linkTaskKey(`${"x".repeat(1999)}y`),
      linkTaskKey(cjk(1100)),
      // Lone surrogates, which UTF-8 would both turn into U+FFFD.
      linkTaskKey(`${"x".repeat(1100)}\uD800`),
      linkTaskKey(`${"x".repeat(1100)}\uDC00`),
    ];
    expect(new Set(hashed).size).toBe(hashed.length);
    for (const key of hashed) {
      expect(key).toMatch(/^[a-z]+:#[0-9a-f]{64}$/u);
      expect(
        isRelayMessage({
          id: "00000000-0000-4000-8000-000000000001",
          type: "link.task",
          key,
          body: {},
        }),
      ).toBe(true);
    }
  });
});
