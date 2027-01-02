import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  VAULT_CHANGED_KEY,
  VAULT_MESSAGES_FEATURE,
  VaultChangedMessage,
} from "./relayHintMessages.ts";
import {
  RELAY_MESSAGES_MAX_BODY_BYTES,
  type RelayMessageTypeDefinition,
  relayMessageJsonBytes,
} from "./relayMessages.ts";
import {
  SHARE_MESSAGES_FEATURE,
  SHARE_MESSAGES_FROM_ENVIRONMENT,
  SHARE_MESSAGES_TO_ENVIRONMENT,
  SHARE_REPORT_KEY,
  SHARE_REPORT_THREADS_MAX,
  ShareGrantsMessage,
  ShareReportMessage,
  ShareStatusMessage,
} from "./shareMessages.ts";
import { THREAD_SHARE_LIMIT } from "./threadShare.ts";

const cjk = (length: number) => "享".repeat(length);
const id = (prefix: string, length = 256) => prefix.padEnd(length, "x");
const at = "2026-12-28T00:00:00.000Z";
const uuid = "0f8fad5b-d9cb-469f-a165-70867728950e";
// An MCP delegated task's thread id without a clientRequestId: 129 characters.
const delegatedTaskThreadId = `thread:delegated-task:command%3Amcp%3A${uuid}%3Adelegate-task%3A${uuid}`;
const definitions = [
  ...SHARE_MESSAGES_FROM_ENVIRONMENT,
  ...SHARE_MESSAGES_TO_ENVIRONMENT,
  VaultChangedMessage,
];
const codecs = new Map(
  definitions.map((definition) => [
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

const share = (index: number) => ({
  id: id(`share-${index}`),
  // A target's label has no limit of its own; a username is at most 191 characters.
  target: { kind: "link", id: id(`target-${index}`), label: cjk(191) },
  role: "collaborator",
  requireApproval: true,
  status: "pending_approval",
  grantedAt: at,
  link: { mode: "multi", expiresAt: at, closedAt: at },
  viaShareId: id(`via-${index}`),
});
const shares = Array.from({ length: THREAD_SHARE_LIMIT }, (_, index) => share(index));
const revokedLinks = Array.from({ length: THREAD_SHARE_LIMIT }, (_, index) => ({
  id: id(`revoked-${index}`),
  expiresAt: at,
}));

const largest: Record<string, unknown> = {
  "share.grants": {
    threadId: id("thread", 512),
    title: cjk(512),
    shares,
    revokedLinks,
    version: 2 ** 52,
  },
  "share.status": {
    threadId: id("thread", 512),
    version: Number.MAX_SAFE_INTEGER,
    shares: shares.map((entry) => ({ id: entry.id, status: "rejected" })),
    claims: Array.from({ length: THREAD_SHARE_LIMIT }, (_, index) => ({
      threadId: id("thread", 512),
      shareId: id(`claim-${index}`),
      linkShareId: id(`share-${index}`),
      accountId: id(`acct-${index}`),
      username: cjk(191),
      claimedAt: at,
    })),
  },
  "share.report": {
    threadIds: Array.from({ length: SHARE_REPORT_THREADS_MAX }, (_, index) =>
      id(`t-${index}`, 512),
    ),
  },
  "vault.changed": { cursor: "c".repeat(32) },
};

const minimal: Record<string, unknown> = {
  "share.grants": { threadId: "t1", title: "", shares: [] },
  "share.status": { threadId: "t1", shares: [], claims: [] },
  "share.report": { threadIds: [] },
  "vault.changed": { cursor: "1" },
};

describe("share and vault hint message types", () => {
  it("defines each type as the design table has it", () => {
    const row = (definition: RelayMessageTypeDefinition) => [
      definition.type,
      definition.latest,
      definition.maxTtlSeconds,
      definition.feature,
    ];
    expect(definitions.map(row)).toEqual([
      ["share.grants", true, undefined, SHARE_MESSAGES_FEATURE],
      ["share.report", true, undefined, SHARE_MESSAGES_FEATURE],
      ["share.status", true, undefined, SHARE_MESSAGES_FEATURE],
      ["vault.changed", true, undefined, VAULT_MESSAGES_FEATURE],
    ]);
    expect([SHARE_REPORT_KEY, VAULT_CHANGED_KEY]).toEqual(["share-report", "vault"]);
  });

  it("keeps every body under the channel's limit with each field at its limit", () => {
    for (const definition of definitions) {
      expect(
        relayMessageJsonBytes(encoded(definition, largest[definition.type])),
        definition.type,
      ).toBeLessThan(RELAY_MESSAGES_MAX_BODY_BYTES);
    }
  });

  it("refuses one share, claim or thread past its limit", () => {
    const [grants, report, status] = [ShareGrantsMessage, ShareReportMessage, ShareStatusMessage];
    const over = <A>(list: ReadonlyArray<A>) => [...list, list[0]];
    const grantsBody = largest["share.grants"] as {
      shares: ReadonlyArray<unknown>;
      revokedLinks: ReadonlyArray<unknown>;
    };
    const statusBody = largest["share.status"] as { claims: ReadonlyArray<unknown> };
    const reportBody = largest["share.report"] as { threadIds: ReadonlyArray<unknown> };
    expect(Exit.isFailure(decode(grants, { ...grantsBody, shares: over(grantsBody.shares) }))).toBe(
      true,
    );
    expect(
      Exit.isFailure(
        decode(grants, { ...grantsBody, revokedLinks: over(grantsBody.revokedLinks) }),
      ),
    ).toBe(true);
    expect(Exit.isFailure(decode(status, { ...statusBody, claims: over(statusBody.claims) }))).toBe(
      true,
    );
    expect(
      Exit.isFailure(decode(report, { ...reportBody, threadIds: over(reportBody.threadIds) })),
    ).toBe(true);
  });

  it("refuses a pushed version past 2^52, so the relay's next one stays a safe integer", () => {
    const body = minimal["share.grants"] as Record<string, unknown>;
    expect(Exit.isFailure(decode(ShareGrantsMessage, { ...body, version: 2 ** 52 + 2 }))).toBe(
      true,
    );
  });

  it("carries a share version as a whole number, on the push and the status", () => {
    for (const definition of [ShareGrantsMessage, ShareStatusMessage]) {
      const body = minimal[definition.type] as Record<string, unknown>;
      expect(decoded(definition, { ...body, version: 1_800_000_000_123 })).toEqual({
        ...body,
        version: 1_800_000_000_123,
      });
      for (const version of [-1, 1.5, "7"]) {
        expect(Exit.isFailure(decode(definition, { ...body, version })), definition.type).toBe(
          true,
        );
      }
    }
  });

  it("takes a delegated task's thread and refuses an id past the relay's column", () => {
    expect(delegatedTaskThreadId).toHaveLength(129);
    const grants = { threadId: delegatedTaskThreadId, title: "", shares: [] };
    expect(decoded(ShareGrantsMessage, grants)).toEqual(grants);
    const report = { threadIds: [delegatedTaskThreadId] };
    expect(decoded(ShareReportMessage, report)).toEqual(report);
    const tooLong = { threadIds: [id("thread", 513)] };
    expect(Exit.isFailure(decode(ShareReportMessage, tooLong))).toBe(true);
  });

  it("decodes bodies without optional fields and drops fields it does not know", () => {
    for (const definition of definitions) {
      const body = minimal[definition.type] as Record<string, unknown>;
      expect(decoded(definition, { ...body, addedLater: [1] }), definition.type).toEqual(body);
    }
    const grants = ShareGrantsMessage;
    const { link: _link, viaShareId: _via, ...bare } = share(0);
    expect(
      decoded(grants, { threadId: "t1", title: "x", shares: [{ ...bare, future: true }] }),
    ).toEqual({
      threadId: "t1",
      title: "x",
      shares: [bare],
    });
  });
});
