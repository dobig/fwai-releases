// The vault side of secret requests: answers from a vault entry, Save to vault, the owner's
// approval of another account's run, an owner's run using an entry with no card, and form fills.
// SecretRequests hands over its ref and store internals; values stay behind one-use refs.
import {
  CommandId,
  SecretRequestError,
  type NodeId,
  type OrchestrationV2SecretRequestVault,
  type OrchestrationV2TurnItem,
  type ProjectId,
  type RunId,
  type SecretRef,
  type SecretRequestAnswerInput,
  type SecretVaultApprovalInput,
  type ThreadId,
  type TurnItemId,
  VaultEntryId,
} from "@t3tools/contracts";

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
    readonly entry: { readonly id: VaultEntryId; readonly name: string };
    readonly label: string;
    readonly reason: string;
    readonly url?: string;
    readonly placeholder?: string;
    readonly delivery?: "file";
    /** Another account's run whose use the owner approved (a group chat's); none for the owner's. */
    readonly accountId?: string;
  }) => Effect.Effect<void, SecretRequestError>;
  /**
   * Uses a vault-backed ref for a form fill and returns its entry. A ref without one is left
   * unused and yields undefined.
   */
  readonly consumeForFill: (input: {
    readonly ref: SecretRef;
    readonly projectId: ProjectId;
  }) => Effect.Effect<VaultEntryId | undefined, SecretRequestError>;
}

// SecretRequests' stored record plus the entry the value came from; only these may fill a page.
// SecretRequests decodes it without `entryId`, so a vault value consumes like a typed one.
const VaultStoredSecret = Schema.fromJsonString(
  Schema.Struct({
    projectId: Schema.String,
    value: Schema.String,
    savedAt: Schema.Number,
    entryId: Schema.optional(VaultEntryId),
  }),
);
const encodeStored = Schema.encodeEffect(VaultStoredSecret);
const decodeStored = Schema.decodeUnknownOption(VaultStoredSecret);

/** SecretRequests.answer's lock, around the scope prepareAnswer's finalizers run in. */
export const scopedIn =
  (lock: Semaphore.Semaphore) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    lock.withPermits(1)(Effect.scoped(effect));

const unavailable = () => new SecretRequestError({ reason: "vault_entry_unavailable" });

export const make = Effect.fn("VaultSecretRequests.make")(function* (
  internals: SecretRequestInternals,
) {
  const { refFor, storeName, readRef, removeLogged, consumeLock } = internals;
  const store = yield* ServerSecretStore.ServerSecretStore;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const vault = yield* VaultService.VaultService;

  const storeNameFor = (threadId: ThreadId, turnItemId: string) =>
    refFor(threadId, turnItemId).pipe(Effect.map(storeName));

  // Create, never overwrite, as SecretRequests does: its own store of the same answer then finds
  // this record and keeps it, entry and all.
  const storeValue = Effect.fnUntraced(function* (
    name: string,
    record: {
      readonly projectId: ProjectId;
      readonly value: string;
      readonly entryId: VaultEntryId;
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
    input: { readonly projectId: ProjectId; readonly entryId: VaultEntryId },
  ) {
    const value = yield* vault.readValue(input.entryId).pipe(Effect.mapError(unavailable));
    yield* storeValue(name, { projectId: input.projectId, value, entryId: input.entryId });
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
      yield* assertEntryInScope(answer.entryId, projectId);
      const name = yield* storeNameFor(input.threadId, item.id);
      const secret = yield* storeFromVault(name, { projectId, entryId: answer.entryId });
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
    if (answer.type !== "save" || !("saveToVault" in answer) || item.fields !== undefined) {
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
    yield* storeValue(yield* storeNameFor(input.threadId, item.id), {
      projectId,
      value: answer.secret,
      entryId: created.id,
    });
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
    if (approval?.requestedByAccountId === undefined) {
      return yield* new SecretRequestError({ reason: "not_found" });
    }
    if (input.decision === "deny") {
      return yield* recordStatus({
        ...pending,
        threadId: input.threadId,
        secretStatus: "declined",
      });
    }
    yield* assertEntryInScope(approval.entryId, pending.projectId);
    yield* storeFromVault(yield* storeNameFor(input.threadId, pending.item.id), {
      projectId: pending.projectId,
      entryId: approval.entryId,
    });
    yield* recordStatus({ ...pending, threadId: input.threadId, secretStatus: "saved" });
    yield* recordVaultUse(approval.entryId, {
      threadId: input.threadId,
      accountId: pending.run.actingAccountId,
      delivery: pending.item.delivery,
    });
  });

  const useVaultEntry: SecretRequestVaultMethods["useVaultEntry"] = Effect.fn(
    "SecretRequests.useVaultEntry",
  )(function* (input) {
    yield* Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId });
    yield* storeFromVault(yield* storeNameFor(input.threadId, input.turnItemId), {
      projectId: input.projectId,
      entryId: input.entry.id,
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

  const consumeForFill: SecretRequestVaultMethods["consumeForFill"] = Effect.fn(
    "SecretRequests.consumeForFill",
  )(
    function* (input) {
      yield* readRef(input);
      const name = storeName(input.ref);
      const stored = yield* store
        .get(name)
        .pipe(Effect.mapError((cause) => new SecretRequestError({ reason: "read_failed", cause })));
      const entryId = Option.flatMap(stored, (bytes) =>
        decodeStored(new TextDecoder().decode(bytes)),
      ).pipe(Option.flatMap((record) => Option.fromUndefinedOr(record.entryId)));
      if (Option.isNone(entryId)) return undefined;
      if (!(yield* removeLogged(name))) {
        return yield* new SecretRequestError({ reason: "consume_failed" });
      }
      return entryId.value;
    },
    consumeLock.withPermits(1),
    Effect.tap((entryId) =>
      entryId === undefined
        ? Effect.void
        : Metrics.increment(Metrics.secretRefsConsumedTotal, { result: "used" }),
    ),
    Effect.tapError(() =>
      Metrics.increment(Metrics.secretRefsConsumedTotal, { result: "rejected" }),
    ),
  );

  const methods: SecretRequestVaultMethods = { answerVaultApproval, useVaultEntry, consumeForFill };
  return { prepareAnswer, methods };
});
