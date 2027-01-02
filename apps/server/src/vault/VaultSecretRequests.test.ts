// The vault side of SecretRequests (VaultSecretRequests): vault answers, Save to vault, owner
// approvals, owner runs using an entry with no card, and form fills.
import { assert, it } from "@effect/vitest";
import {
  NodeId,
  ProjectId,
  RunId,
  SecretRef,
  VaultEntryId,
  type VaultScope,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  projectId,
  providerReference,
  seedEntry,
  threadId,
  turnItemId,
  withService,
} from "./VaultSecretRequests.testkit.ts";

const storeNameOf = (ref: SecretRef) => `secret-request-${ref.slice("secret-ref:".length)}`;

it.effect("a typed answer not saved to the vault binds the page the agent asked on", () =>
  withService(
    ({ service, stored }) =>
      Effect.gen(function* () {
        yield* service.answer({
          threadId,
          turnItemId,
          answer: { type: "save", secret: "typed-password" },
        });
        const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
        assert.deepEqual(yield* service.fillTarget({ ref, projectId }), {
          site: { type: "domains", domains: ["login.example.com"] },
        });
        assert.deepEqual(yield* service.openFill({ ref, projectId }), {
          value: "typed-password",
          site: { type: "domains", domains: ["login.example.com"] },
        });
        yield* service.spendFill({ ref, projectId });
        assert.isFalse(stored.has(storeNameOf(ref)));
        const again = yield* service.openFill({ ref, projectId }).pipe(Effect.flip);
        assert.equal(again.reason, "ref_unavailable");
      }),
    { site: "login.example.com" },
  ),
);

it.effect("the site comes only from the page or the user, never from label, reason or url", () =>
  Effect.gen(function* () {
    // The card names github.com in its url and reason, but no page was open.
    yield* withService(({ service }) =>
      Effect.gen(function* () {
        yield* service.answer({ threadId, turnItemId, answer: { type: "save", secret: "v" } });
        const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
        assert.deepEqual((yield* service.fillTarget({ ref, projectId })).site, { type: "any" });
      }),
    );
    for (const [site, expected] of [
      ["accounts.other.org", { type: "domains", domains: ["accounts.other.org"] }],
      [null, { type: "any" }],
    ] as const) {
      yield* withService(
        ({ service }) =>
          Effect.gen(function* () {
            yield* service.answer({
              threadId,
              turnItemId,
              answer: { type: "save", secret: "v", site },
            });
            const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
            assert.deepEqual((yield* service.fillTarget({ ref, projectId })).site, expected);
          }),
        { site: "login.example.com" },
      );
    }
    yield* withService(
      ({ service, dispatched }) =>
        Effect.gen(function* () {
          const refused = yield* service
            .answer({ threadId, turnItemId, answer: { type: "save", secret: "v", site: "com" } })
            .pipe(Effect.flip);
          assert.equal(refused.reason, "invalid_site");
          assert.equal(dispatched.length, 0);
          assert.isTrue(Option.isNone(yield* service.savedRef({ threadId, turnItemId })));
        }),
      { site: "login.example.com" },
    );
  }),
);

it.effect("Save to vault binds this use the same way and adds an entry", () =>
  Effect.gen(function* () {
    const sites: Array<unknown> = [];
    for (const save of [false, true]) {
      yield* withService(
        ({ service, vault }) =>
          Effect.gen(function* () {
            yield* service.answer({
              threadId,
              turnItemId,
              answer: save
                ? {
                    type: "save",
                    secret: "typed-password",
                    site: "login.example.com",
                    saveToVault: {
                      name: "Example",
                      kind: "password",
                      scope: "global",
                      domains: [],
                    },
                  }
                : { type: "save", secret: "typed-password", site: "login.example.com" },
            });
            const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
            const target = yield* service.fillTarget({ ref, projectId });
            sites.push(target.site);
            const { entries } = yield* vault.list();
            assert.equal(entries.length, save ? 1 : 0);
            assert.equal(target.entryId, save ? entries[0]?.id : undefined);
            assert.equal(yield* service.consume({ ref, projectId }), "typed-password");
          }),
        { site: "login.example.com" },
      );
    }
    assert.deepEqual(sites[0], sites[1]);
  }),
);

it.effect("a value read through a secret provider binds the card's site like a typed one", () =>
  Effect.gen(function* () {
    for (const [answered, expected] of [
      [{}, { type: "domains", domains: ["login.example.com"] }],
      [{ site: "accounts.example.org" }, { type: "domains", domains: ["accounts.example.org"] }],
      [{ site: null }, { type: "any" }],
    ] as const) {
      yield* withService(
        ({ service, stored }) =>
          Effect.gen(function* () {
            yield* service.answer({
              threadId,
              turnItemId,
              answer: { type: "reference", reference: providerReference, ...answered },
            });
            const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
            // Stored with its site, never left to the fallback for refs from before sites.
            const record = JSON.parse(new TextDecoder().decode(stored.get(storeNameOf(ref))));
            assert.deepEqual(record.site, expected);
            assert.deepEqual(yield* service.openFill({ ref, projectId }), {
              value: "provider-password",
              site: expected,
            });
          }),
        { site: "login.example.com" },
      );
    }
  }),
);

it.effect("values from a card with fields are stored as never typed into pages", () =>
  withService(
    ({ service, stored }) =>
      Effect.gen(function* () {
        yield* service.answer({
          threadId,
          turnItemId,
          answer: { type: "save", values: { username: "alice", password: "pw" } },
        });
        const names = [...stored.keys()].filter((name) =>
          /^secret-request-[0-9a-f]{32}$/.test(name),
        );
        assert.equal(names.length, 2);
        for (const name of names) {
          const ref = SecretRef.make(`secret-ref:${name.slice("secret-request-".length)}`);
          assert.deepEqual((yield* service.fillTarget({ ref, projectId })).site, { type: "none" });
        }
      }),
    {
      site: "login.example.com",
      fields: [
        { name: "username", label: "Username" },
        { name: "password", label: "Password" },
      ],
    },
  ),
);

it.effect("only one of two racing fills spends a ref", () =>
  withService(
    ({ service }) =>
      Effect.gen(function* () {
        yield* service.answer({ threadId, turnItemId, answer: { type: "save", secret: "v" } });
        const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
        const results = yield* Effect.forEach(
          [1, 2],
          () => Effect.exit(service.spendFill({ ref, projectId })),
          { concurrency: "unbounded" },
        );
        assert.equal(results.filter((exit) => exit._tag === "Success").length, 1);
      }),
    { site: "example.com" },
  ),
);

it.effect("a ref saved before sites binds its entry's current domains, or any site", () =>
  withService(({ service, stored, vault }) =>
    Effect.gen(function* () {
      yield* service.answer({ threadId, turnItemId, answer: { type: "save", secret: "v" } });
      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      const name = storeNameOf(ref);
      const { site: _site, ...legacy } = JSON.parse(new TextDecoder().decode(stored.get(name)));
      stored.set(name, new TextEncoder().encode(JSON.stringify(legacy)));
      assert.deepEqual((yield* service.fillTarget({ ref, projectId })).site, { type: "any" });

      const entry = yield* vault.create(vaultEntry());
      stored.set(name, new TextEncoder().encode(JSON.stringify({ ...legacy, entryId: entry.id })));
      assert.deepEqual(yield* service.fillTarget({ ref, projectId }), {
        site: { type: "domains", domains: ["github.com"] },
        entryId: entry.id,
      });
    }),
  ),
);

const VAULT_VALUE = "vault-value-hunter2";
const vaultEntry = (scope: VaultScope = "global", name = "Acme login") => ({
  name,
  kind: "password" as const,
  domains: ["github.com"],
  scope,
  value: VAULT_VALUE,
});
const leaks = (value: unknown) => JSON.stringify(value).includes(VAULT_VALUE);

it.effect(
  "a card answered with a vault entry hands over a ref and the card learns only saved",
  () =>
    withService(
      ({ service, dispatched, vault }) =>
        Effect.gen(function* () {
          const entry = yield* vault.create(vaultEntry({ projects: [projectId] }));
          yield* service.answer({
            threadId,
            turnItemId,
            answer: { type: "vault", entryId: entry.id },
          });
          assert.equal(dispatched.length, 1);
          assert.include(dispatched[0] as object, { secretStatus: "saved" });
          assert.notProperty(dispatched[0] as object, "vault");
          assert.isFalse(JSON.stringify(dispatched).includes("Acme"));
          assert.isFalse(leaks(dispatched));

          const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
          assert.deepEqual(yield* service.fillTarget({ ref, projectId }), {
            site: { type: "domains", domains: ["github.com"] },
            entryId: entry.id,
          });
          const used = yield* vault.get(entry.id);
          assert.include(used.lastUse, {
            threadId,
            accountId: "user-bob",
            delivery: "secretRef",
          });
        }),
      { actingAccountId: "user-bob" },
    ),
);

it.effect("an entry from another project is refused until Also allow adds this project", () =>
  withService(({ service, vault }) =>
    Effect.gen(function* () {
      const other = ProjectId.make("project-other");
      const entry = yield* vault.create(vaultEntry({ projects: [other] }));
      const refused = yield* service
        .answer({ threadId, turnItemId, answer: { type: "vault", entryId: entry.id } })
        .pipe(Effect.flip);
      assert.equal(refused.reason, "vault_entry_unavailable");
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "vault", entryId: entry.id, alsoAllowProject: true },
      });
      assert.deepEqual((yield* vault.get(entry.id)).scope, { projects: [other, projectId] });
      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      assert.equal(yield* service.consume({ ref, projectId }), VAULT_VALUE);
    }),
  ),
);

it.effect("a typed answer saved to the vault succeeds or fails with its entry", () =>
  withService(({ service, stored, dispatched, vault }) =>
    Effect.gen(function* () {
      yield* vault.create(vaultEntry());
      const saveToVault = {
        name: "Acme login",
        kind: "password" as const,
        scope: "global" as const,
        domains: ["github.com"],
      };
      const taken = yield* service
        .answer({
          threadId,
          turnItemId,
          answer: { type: "save", secret: "typed-value", saveToVault },
        })
        .pipe(Effect.flip);
      assert.equal(taken.reason, "vault_name_taken");
      assert.equal(dispatched.length, 0);
      assert.isFalse(Array.from(stored.keys()).some((name) => name.startsWith("secret-request-r")));
      assert.isTrue(Option.isNone(yield* service.savedRef({ threadId, turnItemId })));

      yield* service.answer({
        threadId,
        turnItemId,
        answer: {
          type: "save",
          secret: "typed-value",
          saveToVault: { ...saveToVault, name: "Acme backup" },
        },
      });
      const saved = (yield* vault.list()).entries.find((entry) => entry.name === "Acme backup");
      assert.isDefined(saved);
      assert.equal(yield* vault.readValue(saved!.id), "typed-value");
      assert.isFalse(JSON.stringify(dispatched).includes("Acme"));
      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      assert.equal((yield* service.fillTarget({ ref, projectId })).entryId, saved!.id);
    }),
  ),
);

it.effect("a typed answer whose record fails takes its new vault entry back", () =>
  withService(
    ({ service, vault }) =>
      Effect.gen(function* () {
        const failed = yield* service
          .answer({
            threadId,
            turnItemId,
            answer: {
              type: "save",
              secret: "typed-value",
              saveToVault: { name: "GH", kind: "token", scope: "global", domains: [] },
            },
          })
          .pipe(Effect.flip);
        assert.equal(failed.reason, "record_failed");
        assert.deepEqual((yield* vault.list()).entries, []);
      }),
    { failedRecords: 1 },
  ),
);

it.effect("the owner's run uses an entry with no card, shown as Used <name>", () =>
  withService(({ service, dispatched, vault }) =>
    Effect.gen(function* () {
      const entry = yield* vault.create(vaultEntry());
      yield* service.useVaultEntry({
        threadId,
        runId: RunId.make("run-1"),
        nodeId: NodeId.make("node-root"),
        turnItemId,
        projectId,
        entry,
        label: "GitHub login",
        reason: "Sign in to GitHub.",
      });
      assert.include(dispatched[0] as object, { secretStatus: "saved" });
      assert.deepEqual((dispatched[0] as { vault?: unknown }).vault, {
        entryId: entry.id,
        entryName: "Acme login",
      });
      assert.isFalse(leaks(dispatched));
      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      assert.equal(yield* service.consume({ ref, projectId }), VAULT_VALUE);
      const used = yield* vault.get(entry.id);
      assert.isUndefined(used.lastUse?.accountId);
      assert.equal(used.lastUse?.delivery, "secretRef");
    }),
  ),
);

it.effect("tells which entry a ref holds without using it up, and nothing for other refs", () =>
  withService(({ service, vault }) =>
    Effect.gen(function* () {
      const entry = yield* vault.create(vaultEntry());
      yield* service.useVaultEntry({
        threadId,
        runId: RunId.make("run-1"),
        nodeId: NodeId.make("node-root"),
        turnItemId,
        projectId,
        entry,
        label: "GitHub login",
        reason: "Sign in to GitHub.",
      });
      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      assert.equal(yield* service.entryIdOfRef(ref), entry.id);
      assert.equal((yield* service.fillTarget({ ref, projectId })).entryId, entry.id);
      yield* service.spendFill({ ref, projectId });
      assert.isUndefined(yield* service.entryIdOfRef(ref));
      assert.isUndefined(yield* service.entryIdOfRef("not a ref"));
    }),
  ),
);

it.effect("a typed value used once holds no entry", () =>
  withService(
    ({ service }) =>
      Effect.gen(function* () {
        yield* service.answer({ threadId, turnItemId, answer: { type: "save", secret: "v" } });
        const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
        assert.isUndefined(yield* service.entryIdOfRef(ref));
      }),
    { site: "example.com" },
  ),
);

const approvalFor = (entryId: VaultEntryId) => ({
  entryId,
  entryName: "GitHub",
  requestedByAccountId: "user-bob",
});

it.effect("the owner allows another account's run one use; the first answer wins", () =>
  Effect.gen(function* () {
    const entryId = VaultEntryId.make("entry-approval");
    yield* withService(
      ({ service, stored, dispatched, vault }) =>
        Effect.gen(function* () {
          seedEntry(stored, entryId);
          const typed = yield* service
            .answer({ threadId, turnItemId, answer: { type: "save", secret: "typed" } })
            .pipe(Effect.flip);
          assert.equal(typed.reason, "not_found", "an approval takes no typed value");

          yield* service.answerVaultApproval({ threadId, turnItemId, decision: "allow" });
          assert.include(dispatched[0] as object, { secretStatus: "saved" });
          assert.deepEqual((dispatched[0] as { vault?: unknown }).vault, approvalFor(entryId));
          assert.isFalse(leaks(dispatched));
          const again = yield* service
            .answerVaultApproval({ threadId, turnItemId, decision: "deny" })
            .pipe(Effect.flip);
          assert.equal(again.reason, "already_answered");
          const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
          assert.equal(yield* service.consume({ ref, projectId }), VAULT_VALUE);
          assert.equal((yield* vault.get(entryId)).lastUse?.accountId, "user-bob");
        }),
      { vault: approvalFor(entryId), actingAccountId: "user-bob" },
    );
  }),
);

it.effect("of two answers to one approval at the same moment only the first counts", () =>
  Effect.gen(function* () {
    const entryId = VaultEntryId.make("entry-race");
    yield* withService(
      ({ service, stored, dispatched, vault }) =>
        Effect.gen(function* () {
          seedEntry(stored, entryId, []);
          const answers = yield* Effect.forEach(
            ["one.example.com", "two.example.com"],
            (site) =>
              Effect.exit(
                service.answerVaultApproval({ threadId, turnItemId, decision: "allow", site }),
              ),
            { concurrency: "unbounded" },
          );
          assert.deepEqual(
            answers.map(({ _tag }) => _tag),
            ["Success", "Failure"],
          );
          assert.include(String(answers[1]), "already");
          assert.lengthOf(dispatched, 1);
          assert.deepEqual((yield* vault.get(entryId)).domains, ["one.example.com"]);
        }),
      { vault: confirmFor(entryId, undefined) },
    );
  }),
);

it.effect("a denied approval stores nothing, and a plain card is not an approval", () =>
  Effect.gen(function* () {
    const entryId = VaultEntryId.make("entry-approval");
    yield* withService(
      ({ service, stored, dispatched }) =>
        Effect.gen(function* () {
          seedEntry(stored, entryId);
          yield* service.answerVaultApproval({ threadId, turnItemId, decision: "deny" });
          assert.include(dispatched[0] as object, { secretStatus: "declined" });
          assert.deepEqual((dispatched[0] as { vault?: unknown }).vault, approvalFor(entryId));
          assert.isTrue(Option.isNone(yield* service.savedRef({ threadId, turnItemId })));
          assert.isFalse(leaks(Array.from(stored.keys())));
        }),
      { vault: approvalFor(entryId), actingAccountId: "user-bob" },
    );
    yield* withService(({ service }) =>
      Effect.gen(function* () {
        const refused = yield* service
          .answerVaultApproval({ threadId, turnItemId, decision: "allow" })
          .pipe(Effect.flip);
        assert.equal(refused.reason, "not_found");
      }),
    );
  }),
);

it.effect("a vault entry does not answer a card with fields, and is not marked used", () =>
  withService(
    ({ service, dispatched, vault }) =>
      Effect.gen(function* () {
        const entry = yield* vault.create(vaultEntry());
        const refused = yield* service
          .answer({ threadId, turnItemId, answer: { type: "vault", entryId: entry.id } })
          .pipe(Effect.flip);
        assert.equal(refused.reason, "fields_mismatch");
        assert.equal(dispatched.length, 0);
        assert.isUndefined((yield* vault.get(entry.id)).lastUse);
      }),
    { fields: [{ name: "token", label: "Token" }] },
  ),
);

it.effect("a vault answer that loses to the card closing keeps no value and no use", () =>
  withService(
    ({ service, stored, vault }) =>
      Effect.gen(function* () {
        const entry = yield* vault.create(vaultEntry());
        const lost = yield* service
          .answer({ threadId, turnItemId, answer: { type: "vault", entryId: entry.id } })
          .pipe(Effect.flip);
        assert.equal(lost.reason, "agent_stopped");
        assert.isFalse(
          leaks(
            Array.from(stored.values(), (bytes) => new TextDecoder().decode(bytes)).filter(
              (text) => !text.includes('"version"'),
            ),
          ),
        );
        assert.isUndefined((yield* vault.get(entry.id)).lastUse);
      }),
    { closedFirst: true },
  ),
);

it.effect("a Save to vault answer that loses to the card closing takes its entry back", () =>
  withService(
    ({ service, vault }) =>
      Effect.gen(function* () {
        const lost = yield* service
          .answer({
            threadId,
            turnItemId,
            answer: {
              type: "save",
              secret: "typed-value",
              saveToVault: { name: "GH", kind: "token", scope: "global", domains: [] },
            },
          })
          .pipe(Effect.flip);
        assert.equal(lost.reason, "agent_stopped");
        assert.deepEqual((yield* vault.list()).entries, []);
      }),
    { closedFirst: true },
  ),
);

it.effect("an entry without domains is not typed into pages until a site is confirmed", () =>
  withService(({ service, vault }) =>
    Effect.gen(function* () {
      const entry = yield* vault.create({ ...vaultEntry(), domains: [] });
      yield* service.answer({ threadId, turnItemId, answer: { type: "vault", entryId: entry.id } });
      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      assert.deepEqual(yield* service.fillTarget({ ref, projectId }), {
        site: { type: "unconfirmed" },
        entryId: entry.id,
      });
      // Every other secretRef tool takes it as before.
      assert.equal(yield* service.consume({ ref, projectId }), VAULT_VALUE);
    }),
  ),
);

const confirmFor = (entryId: VaultEntryId, requestedByAccountId?: string) => ({
  entryId,
  entryName: "GitHub",
  confirmSite: true,
  ...(requestedByAccountId === undefined ? {} : { requestedByAccountId }),
});

it.effect("the owner confirms the site of an entry without domains, and it is written back", () =>
  Effect.gen(function* () {
    const entryId = VaultEntryId.make("entry-no-domains");
    for (const requestedByAccountId of [undefined, "user-bob"]) {
      yield* withService(
        ({ service, stored, dispatched, vault }) =>
          Effect.gen(function* () {
            seedEntry(stored, entryId, []);
            const invalid = yield* service
              .answerVaultApproval({ threadId, turnItemId, decision: "allow", site: "com" })
              .pipe(Effect.flip);
            assert.equal(invalid.reason, "invalid_site");
            assert.deepEqual((yield* vault.get(entryId)).domains, []);

            yield* service.answerVaultApproval({
              threadId,
              turnItemId,
              decision: "allow",
              site: "accounts.example.com",
            });
            assert.include(dispatched[0] as object, { secretStatus: "saved" });
            assert.deepEqual((yield* vault.get(entryId)).domains, ["accounts.example.com"]);
            const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
            assert.deepEqual((yield* service.fillTarget({ ref, projectId })).site, {
              type: "domains",
              domains: ["accounts.example.com"],
            });
            assert.isFalse(leaks(dispatched));
          }),
        {
          vault: confirmFor(entryId, requestedByAccountId),
          site: "login.example.com",
          ...(requestedByAccountId === undefined ? {} : { actingAccountId: requestedByAccountId }),
        },
      );
    }
  }),
);

it.effect("an approval without a site confirms the page the agent asked on", () =>
  Effect.gen(function* () {
    const entryId = VaultEntryId.make("entry-no-domains");
    yield* withService(
      ({ service, stored, vault }) =>
        Effect.gen(function* () {
          seedEntry(stored, entryId, []);
          yield* service.answerVaultApproval({ threadId, turnItemId, decision: "allow" });
          assert.deepEqual((yield* vault.get(entryId)).domains, ["login.example.com"]);
        }),
      { vault: confirmFor(entryId), site: "login.example.com" },
    );
    yield* withService(
      ({ service, stored }) =>
        Effect.gen(function* () {
          seedEntry(stored, entryId, []);
          const refused = yield* service
            .answerVaultApproval({ threadId, turnItemId, decision: "allow" })
            .pipe(Effect.flip);
          assert.equal(refused.reason, "site_required");
        }),
      { vault: confirmFor(entryId) },
    );
  }),
);
