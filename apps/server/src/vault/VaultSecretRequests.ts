// The vault side of secret requests: vault answers, Save to vault, owner approvals and site
// confirmations, an owner's run using an entry with no card, and form fills. Every ref an answer
// makes stores its site, so only a ref from before sites has none. Values stay behind one-use refs.
import {
  CommandId,
  SecretRequestError,
  VAULT_DOMAINS_MAX,
  type NodeId,
  type OrchestrationV2SecretRequestVault,
  type OrchestrationV2TurnItem,
  type ProjectId,
  type RunId,
  type SecretReference,
  type SecretRef,
  type SecretRequestAnswerInput,
  type SecretVaultApprovalInput,
  type ThreadId,
  type TurnItemId,
  VaultEntryId,
  type VaultEntrySummary,
} from "@t3tools/contracts";

import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as Metrics from "../observability/Metrics.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as Domains from "./domains.ts";
import * as VaultService from "./VaultService.ts";

type SecretRequestItem = Extract<OrchestrationV2TurnItem, { readonly type: "secret_request" }>;

/** What SecretRequests shares with its vault side. */
export interface SecretRequestInternals {
  readonly refFor: (
    threadId: ThreadId,
    turnItemId: string,
    field?: string,
  ) => Effect.Effect<SecretRef>;
  readonly storeName: (ref: SecretRef) => string;
  /** A live ref's value, left in the store; fails for an invalid, foreign or expired ref. */
  readonly readRef: (input: {
    readonly ref: SecretRef;
    readonly projectId: ProjectId;
  }) => Effect.Effect<string, SecretRequestError>;
  readonly removeLogged: (name: string) => Effect.Effect<boolean>;
  readonly consumeLock: Semaphore.Semaphore;
  /** One answer at a time, whichever kind: an approval shows in several places at once. */
  readonly answerLock: Semaphore.Semaphore;
}

/** The methods SecretRequests adds to its service for the vault. */
export interface SecretRequestVaultMethods {
  /** The owner allows or denies another account's run one use of an entry. */
  readonly answerVaultApproval: (
    input: SecretVaultApprovalInput,
  ) => Effect.Effect<void, SecretRequestError>;
  /**
   * An owner's run uses an in-scope entry with no card. Stores it under the request's ref, as a
   * saved answer would be, and records "Used <name>" and the use.
   */
  readonly useVaultEntry: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly nodeId: NodeId;
    readonly turnItemId: TurnItemId;
    readonly projectId: ProjectId;
    readonly entry: Pick<VaultEntrySummary, "id" | "name" | "domains">;
    readonly label: string;
    readonly reason: string;
    readonly url?: string;
    readonly placeholder?: string;
    readonly delivery?: "file";
    /** Another account's run whose use the owner approved (a group chat's); none for the owner's. */
    readonly accountId?: string;
  }) => Effect.Effect<void, SecretRequestError>;
  /** The vault entry a ref's value came from, without using the ref; undefined for any other. */
  readonly entryIdOfRef: (ref: string) => Effect.Effect<VaultEntryId | undefined>;
  /** Where a live ref may be typed into pages, and the entry it came from; leaves it unused. */
  readonly fillTarget: (input: FillRefInput) => Effect.Effect<FillTarget, SecretRequestError>;
  /** A live ref's value and site for the browser that types it, in this process; leaves it unused. */
  readonly openFill: (
    input: FillRefInput,
  ) => Effect.Effect<
    { readonly value: string; readonly site: Domains.FillSite },
    SecretRequestError
  >;
  /**
   * Uses the ref up just before its value is typed, so a fill refused before typing can retry and
   * one that started typing cannot run again. Of two racing fills, only one spends it.
   */
  readonly spendFill: (input: FillRefInput) => Effect.Effect<void, SecretRequestError>;
}

interface FillRefInput {
  readonly ref: SecretRef;
  readonly projectId: ProjectId;
}

export interface FillTarget {
  readonly site: Domains.FillSite;
  /** The vault entry the value came from, for its usage record. */
  readonly entryId?: VaultEntryId | undefined;
}

const StoredSite = Schema.Union([
  Schema.Struct({ type: Schema.Literal("any") }),
  Schema.Struct({ type: Schema.Literal("domains"), domains: Schema.Array(Schema.String) }),
  Schema.Struct({ type: Schema.Literal("unconfirmed") }),
  Schema.Struct({ type: Schema.Literal("none") }),
]);

// SecretRequests' stored record plus the entry the value came from and the site it may be typed
// into pages on. SecretRequests decodes it without them, so every ref consumes alike. A record
// from before `site` binds its entry's current domains, or any site without an entry.
const VaultStoredSecret = Schema.fromJsonString(
  Schema.Struct({
    projectId: Schema.String,
    value: Schema.String,
    savedAt: Schema.Number,
    entryId: Schema.optional(VaultEntryId),
    site: Schema.optional(StoredSite),
  }),
);
const REF_PATTERN = /^secret-ref:[0-9a-f]{32}$/;
const encodeStored = Schema.encodeEffect(VaultStoredSecret);
const decodeStored = Schema.decodeUnknownOption(VaultStoredSecret);

/** SecretRequests.answer's lock, around the scope prepareAnswer's finalizers run in. */
export const scopedIn =
  (lock: Semaphore.Semaphore) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    lock.withPermits(1)(Effect.scoped(effect));

const unavailable = () => new SecretRequestError({ reason: "vault_entry_unavailable" });

/** An entry's domains bind its value; one without domains waits for the user to confirm a site. */
const entrySite = (entry: Pick<VaultEntrySummary, "domains">): Domains.FillSite =>
  entry.domains.length > 0 ? { type: "domains", domains: entry.domains } : { type: "unconfirmed" };

/** The site the user left on the card, else the page the agent asked on, else any site. */
const answerSite = (
  answer: SecretRequestAnswerInput["answer"],
  item: Pick<SecretRequestItem, "site">,
): Effect.Effect<Domains.FillSite, SecretRequestError> => {
  const answered = "site" in answer ? answer.site : undefined;
  if (answered === null) return Effect.succeed({ type: "any" });
  const typed = answered ?? item.site;
  if (typed === undefined) return Effect.succeed({ type: "any" });
  const host = Domains.bindableSite(typed);
  return host === null
    ? Effect.fail(new SecretRequestError({ reason: "invalid_site" }))
    : Effect.succeed({ type: "domains", domains: [host] });
};

export const make = Effect.fn("VaultSecretRequests.make")(function* (
  internals: SecretRequestInternals,
) {
  const { refFor, storeName, readRef, removeLogged, consumeLock, answerLock } = internals;
  const store = yield* ServerSecretStore.ServerSecretStore;
  const resolver = yield* SecretResolver.SecretResolver;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const vault = yield* VaultService.VaultService;

  const storeNameFor = (threadId: ThreadId, turnItemId: string, field?: string) =>
    refFor(threadId, turnItemId, field).pipe(Effect.map(storeName));

  // As SecretRequests reads a reference answer, which then finds this read's value stored.
  const readReference = Effect.fnUntraced(function* (reference: SecretReference) {
    yield* resolver.invalidate([reference]);
    const [value] = yield* resolver.read([reference]);
    if (value === undefined || value.trim() === "") {
      return yield* new SecretRequestError({
        reason: "reference_unreadable",
        provider: yield* resolver.label(reference.provider),
      });
    }
    return value;
  });

  // Create, never overwrite, as SecretRequests does: its own store of the same answer then finds
  // this record and keeps it, entry and all.
  const storeValue = Effect.fnUntraced(function* (
    name: string,
    record: {
      readonly projectId: ProjectId;
      readonly value: string;
      readonly entryId?: VaultEntryId;
      readonly site: Domains.FillSite;
    },
  ) {
    const encoded = yield* encodeStored({
      ...record,
      savedAt: yield* Clock.currentTimeMillis,
    }).pipe(Effect.orDie);
    yield* store.create(name, new TextEncoder().encode(encoded)).pipe(
      Effect.catchIf(ServerSecretStore.isSecretAlreadyExistsError, () => Effect.void),
      Effect.mapError((error) => new SecretRequestError({ reason: "store_failed", cause: error })),
    );
  });

  const storeFromVault = Effect.fnUntraced(function* (
    name: string,
    input: {
      readonly projectId: ProjectId;
      readonly entry: Pick<VaultEntrySummary, "id" | "domains">;
      readonly site?: Domains.FillSite;
    },
  ) {
    const value = yield* vault.readValue(input.entry.id).pipe(Effect.mapError(unavailable));
    yield* storeValue(name, {
      projectId: input.projectId,
      value,
      entryId: input.entry.id,
      site: input.site ?? entrySite(input.entry),
    });
    return value;
  });

  const assertEntryInScope = Effect.fnUntraced(function* (
    entryId: VaultEntryId,
    projectId: ProjectId,
  ) {
    const entry = yield* vault.get(entryId).pipe(Effect.mapError(unavailable));
    if (entry.scope !== "global" && !entry.scope.projects.includes(projectId)) {
      return yield* unavailable();
    }
    return entry;
  });

  /** Writes the site the owner confirmed back to an entry without domains; it binds this use. */
  const confirmEntrySite = Effect.fnUntraced(function* (
    entry: VaultEntrySummary,
    typed: string | undefined,
  ) {
    if (typed === undefined) return yield* new SecretRequestError({ reason: "site_required" });
    const host = Domains.bindableSite(typed);
    if (host === null) return yield* new SecretRequestError({ reason: "invalid_site" });
    const domains = [...new Set([...entry.domains, host])].slice(0, VAULT_DOMAINS_MAX);
    const updated = yield* vault.update({ id: entry.id, domains }).pipe(
      Effect.mapError(
        (error) =>
          new SecretRequestError({
            reason: error.reason === "not_found" ? "vault_entry_unavailable" : "store_failed",
          }),
      ),
    );
    return { type: "domains", domains: updated.domains } satisfies Domains.FillSite;
  });

  // Usage is bookkeeping: a failed write must not take back a value already handed over.
  const recordVaultUse = (
    entryId: VaultEntryId,
    usage: {
      readonly threadId: ThreadId;
      readonly accountId: string | undefined;
      readonly delivery: "file" | undefined;
    },
  ) =>
    DateTime.now.pipe(
      Effect.flatMap((now) =>
        vault.recordUse(entryId, {
          at: DateTime.formatIso(now),
          threadId: usage.threadId,
          ...(usage.accountId === undefined ? {} : { accountId: usage.accountId }),
          delivery: usage.delivery === "file" ? "file" : "secretRef",
        }),
      ),
      Effect.catch((error) =>
        Effect.logWarning("Could not record a vault entry use", { reason: error.reason }),
      ),
    );

  /**
   * Runs in SecretRequests.answer once the card is known to be pending, inside its scope. Refuses
   * an approval card, and turns a vault answer into the typed answer of the entry's value. The
   * value is stored first with its entry; a new Save to vault entry goes again if the answer fails,
   * and a used entry records its use once the answer succeeds.
   */
  const prepareAnswer = Effect.fnUntraced(function* (
    input: SecretRequestAnswerInput,
    item: SecretRequestItem,
    run: { readonly actingAccountId?: string | undefined },
    projectId: ProjectId,
  ): Effect.fn.Return<SecretRequestAnswerInput, SecretRequestError, Scope.Scope> {
    // A vault approval is answered with answerVaultApproval, never with a value.
    if (item.vault !== undefined) return yield* new SecretRequestError({ reason: "not_found" });
    const { answer } = input;
    // An entry holds one value, so it answers only a request without fields.
    if (answer.type === "vault") {
      if (item.fields !== undefined) {
        return yield* new SecretRequestError({ reason: "fields_mismatch" });
      }
      if (answer.alsoAllowProject === true) {
        yield* vault.allowProject({ id: answer.entryId, projectId }).pipe(
          Effect.mapError(
            (error) =>
              new SecretRequestError({
                reason: error.reason === "not_found" ? "vault_entry_unavailable" : "store_failed",
              }),
          ),
        );
      }
      const entry = yield* assertEntryInScope(answer.entryId, projectId);
      const name = yield* storeNameFor(input.threadId, item.id);
      const secret = yield* storeFromVault(name, { projectId, entry });
      yield* Effect.addFinalizer((exit) =>
        Exit.isSuccess(exit)
          ? recordVaultUse(answer.entryId, {
              threadId: input.threadId,
              accountId: run.actingAccountId,
              delivery: item.delivery,
            })
          : Effect.void,
      );
      return { ...input, answer: { type: "save", secret } };
    }
    if (answer.type === "decline") return input;
    // A card with fields records no site, and its values are not typed into pages.
    if (item.fields !== undefined) {
      if (answer.type !== "save" || !("values" in answer)) return input;
      const fields = new Set(item.fields.map((field) => field.name));
      for (const [field, value] of Object.entries(answer.values)) {
        if (!fields.has(field)) continue;
        const name = yield* storeNameFor(input.threadId, item.id, field);
        yield* Effect.addFinalizer((exit) =>
          Exit.isFailure(exit) ? removeLogged(name) : Effect.void,
        );
        yield* storeValue(name, { projectId, value, site: { type: "none" } });
      }
      return input;
    }
    if (answer.type !== "reference" && (answer.type !== "save" || !("secret" in answer))) {
      return input;
    }
    // Typed, read through a secret provider, saved to the vault or not: this use binds the same
    // site. A file request is never typed.
    const site =
      item.delivery === "file" ? ({ type: "any" } as const) : yield* answerSite(answer, item);
    const name = yield* storeNameFor(input.threadId, item.id);
    // SecretRequests clears its own failures; this covers one that ends the answer before it stores.
    yield* Effect.addFinalizer((exit) => (Exit.isFailure(exit) ? removeLogged(name) : Effect.void));
    if (answer.type === "reference") {
      const secret = yield* readReference(answer.reference);
      yield* storeValue(name, { projectId, value: secret, site });
      return { ...input, answer: { type: "save", secret } };
    }
    if (!("saveToVault" in answer)) {
      yield* storeValue(name, { projectId, value: answer.secret, site });
      return input;
    }
    // The typed answer and its vault copy succeed or fail together: a vault failure leaves the
    // card pending, and a failed answer removes the entry it created.
    const created = yield* vault.create({ ...answer.saveToVault, value: answer.secret }).pipe(
      Effect.mapError(
        (error) =>
          new SecretRequestError({
            reason: error.reason === "name_taken" ? "vault_name_taken" : "vault_save_failed",
          }),
      ),
    );
    yield* Effect.addFinalizer((exit) =>
      Exit.hasFails(exit) ? vault.delete(created.id).pipe(Effect.ignore) : Effect.void,
    );
    yield* storeValue(name, { projectId, value: answer.secret, entryId: created.id, site });
    return input;
  });

  const loadPending = Effect.fnUntraced(function* (threadId: ThreadId, turnItemId: string) {
    const records = yield* threadManagement
      .getThreadRecords(threadId, ["runs", "turnItems"], {
        turnItemTypes: ["secret_request"],
        messageRoles: [],
      })
      .pipe(Effect.mapError((cause) => new SecretRequestError({ reason: "load_failed", cause })));
    const item = records.turnItems.find((candidate) => candidate.id === turnItemId);
    if (item?.type !== "secret_request" || item.runId === null || item.nodeId === null) {
      return yield* new SecretRequestError({ reason: "not_found" });
    }
    if (item.secretStatus !== "pending") {
      return yield* new SecretRequestError({ reason: "already_answered" });
    }
    const run = records.runs.find((candidate) => candidate.id === item.runId);
    if (run === undefined || ThreadManagementService.isTerminalRunStatus(run.status)) {
      return yield* new SecretRequestError({ reason: "agent_stopped" });
    }
    return {
      item,
      run,
      runId: item.runId,
      nodeId: item.nodeId,
      projectId: records.thread.projectId,
    };
  });

  /**
   * Records the card's new status, then makes sure it stuck: the wait may have closed the card,
   * and no one receives the ref of an unrecorded answer, so its value is deleted.
   */
  const recordStatus = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly nodeId: NodeId;
    readonly item: Pick<
      SecretRequestItem,
      "id" | "label" | "reason" | "url" | "placeholder" | "delivery" | "vault"
    >;
    readonly secretStatus: "saved" | "declined";
    readonly vault?: OrchestrationV2SecretRequestVault;
  }) {
    const { item } = input;
    const vaultRecord = input.vault ?? item.vault;
    const removeValue = storeNameFor(input.threadId, item.id).pipe(Effect.flatMap(removeLogged));
    yield* threadManagement
      .dispatch({
        type: "secret_request.record",
        commandId: CommandId.make(`secret-request:${item.id}:${input.secretStatus}`),
        threadId: input.threadId,
        runId: input.runId,
        nodeId: input.nodeId,
        turnItemId: item.id,
        label: item.label,
        reason: item.reason,
        ...(item.url === undefined ? {} : { url: item.url }),
        ...(item.placeholder === undefined ? {} : { placeholder: item.placeholder }),
        ...(item.delivery === undefined ? {} : { delivery: item.delivery }),
        secretStatus: input.secretStatus,
        ...(vaultRecord === undefined ? {} : { vault: vaultRecord }),
      })
      .pipe(
        Effect.mapError((cause) => new SecretRequestError({ reason: "record_failed", cause })),
        // Clear failed saves so the pending card can be answered again.
        Effect.tapError(() => (input.secretStatus === "saved" ? removeValue : Effect.void)),
      );
    if (input.secretStatus !== "saved") return;
    const recorded = yield* threadManagement
      .getThreadRecords(input.threadId, ["turnItems"], {
        turnItemTypes: ["secret_request"],
        messageRoles: [],
      })
      .pipe(Effect.mapError((cause) => new SecretRequestError({ reason: "record_failed", cause })));
    const card = recorded.turnItems.find((candidate) => candidate.id === item.id);
    if (card?.type === "secret_request" && card.secretStatus !== "saved") {
      yield* removeValue;
      return yield* new SecretRequestError({ reason: "agent_stopped" });
    }
  });

  const answerVaultApproval: SecretRequestVaultMethods["answerVaultApproval"] = Effect.fn(
    "SecretRequests.answerVaultApproval",
  )(function* (input) {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.thread_id": input.threadId,
      "secret_request.decision": input.decision,
    });
    const pending = yield* loadPending(input.threadId, input.turnItemId);
    const approval = pending.item.vault;
    if (
      approval === undefined ||
      (approval.requestedByAccountId === undefined && approval.confirmSite !== true)
    ) {
      return yield* new SecretRequestError({ reason: "not_found" });
    }
    if (input.decision === "deny") {
      return yield* recordStatus({
        ...pending,
        threadId: input.threadId,
        secretStatus: "declined",
      });
    }
    const entry = yield* assertEntryInScope(approval.entryId, pending.projectId);
    const site =
      approval.confirmSite === true
        ? yield* confirmEntrySite(entry, input.site ?? pending.item.site)
        : undefined;
    yield* storeFromVault(yield* storeNameFor(input.threadId, pending.item.id), {
      projectId: pending.projectId,
      entry,
      ...(site === undefined ? {} : { site }),
    });
    yield* recordStatus({ ...pending, threadId: input.threadId, secretStatus: "saved" });
    yield* recordVaultUse(approval.entryId, {
      threadId: input.threadId,
      accountId: pending.run.actingAccountId,
      delivery: pending.item.delivery,
    });
  }, answerLock.withPermits(1));

  const useVaultEntry: SecretRequestVaultMethods["useVaultEntry"] = Effect.fn(
    "SecretRequests.useVaultEntry",
  )(function* (input) {
    yield* Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId });
    yield* storeFromVault(yield* storeNameFor(input.threadId, input.turnItemId), {
      projectId: input.projectId,
      entry: input.entry,
    });
    yield* recordStatus({
      threadId: input.threadId,
      runId: input.runId,
      nodeId: input.nodeId,
      item: {
        id: input.turnItemId,
        label: input.label,
        reason: input.reason,
        ...(input.url === undefined ? {} : { url: input.url }),
        ...(input.placeholder === undefined ? {} : { placeholder: input.placeholder }),
        ...(input.delivery === undefined ? {} : { delivery: input.delivery }),
      },
      secretStatus: "saved",
      vault: { entryId: input.entry.id, entryName: input.entry.name },
    });
    yield* recordVaultUse(input.entry.id, {
      threadId: input.threadId,
      accountId: input.accountId,
      delivery: input.delivery,
    });
  });

  const readFill = Effect.fnUntraced(function* (input: FillRefInput) {
    const value = yield* readRef(input);
    const stored = yield* store
      .get(storeName(input.ref))
      .pipe(Effect.mapError((cause) => new SecretRequestError({ reason: "read_failed", cause })));
    const record = Option.flatMap(stored, (bytes) =>
      decodeStored(new TextDecoder().decode(bytes)),
    ).pipe(Option.getOrUndefined);
    const entryId = record?.entryId;
    // A ref stored before sites existed: its entry's current domains, or any site.
    const site: Domains.FillSite =
      record?.site ??
      (entryId === undefined
        ? { type: "any" }
        : entrySite(yield* vault.get(entryId).pipe(Effect.orElseSucceed(() => ({ domains: [] })))));
    return { value, site, entryId };
  });

  const fillTarget: SecretRequestVaultMethods["fillTarget"] = Effect.fn(
    "SecretRequests.fillTarget",
  )(function* (input) {
    const { site, entryId } = yield* readFill(input);
    return { site, ...(entryId === undefined ? {} : { entryId }) };
  });

  const openFill: SecretRequestVaultMethods["openFill"] = Effect.fn("SecretRequests.openFill")(
    function* (input) {
      const { value, site } = yield* readFill(input);
      return { value, site };
    },
  );

  const spendFill: SecretRequestVaultMethods["spendFill"] = Effect.fn("SecretRequests.spendFill")(
    function* (input) {
      yield* readRef(input);
      if (!(yield* removeLogged(storeName(input.ref)))) {
        return yield* new SecretRequestError({ reason: "consume_failed" });
      }
    },
    consumeLock.withPermits(1),
    Effect.tap(() => Metrics.increment(Metrics.secretRefsConsumedTotal, { result: "used" })),
    Effect.tapError(() =>
      Metrics.increment(Metrics.secretRefsConsumedTotal, { result: "rejected" }),
    ),
  );

  const entryIdOfRef: SecretRequestVaultMethods["entryIdOfRef"] = Effect.fn(
    "SecretRequests.entryIdOfRef",
  )(function* (ref) {
    if (!REF_PATTERN.test(ref)) return undefined;
    const stored = yield* store.get(storeName(ref as SecretRef));
    return Option.getOrUndefined(
      Option.flatMap(stored, (bytes) => decodeStored(new TextDecoder().decode(bytes))),
    )?.entryId;
  }, Effect.orDie);

  const methods: SecretRequestVaultMethods = {
    answerVaultApproval,
    useVaultEntry,
    entryIdOfRef,
    fillTarget,
    openFill,
    spendFill,
  };
  return { prepareAnswer, methods };
});
