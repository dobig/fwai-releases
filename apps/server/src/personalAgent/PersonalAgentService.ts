import {
  CommandId,
  LinkChainId,
  LinkGroupId,
  MessageId,
  NodeId,
  PersonalAgentError,
  flagSuspicious,
  isAgentRequestOpen,
  personalAgentGrantFor,
  type AgentNeed,
  ThreadId,
  type AgentEnvironmentRecord,
  type AgentProposal,
  type AgentProposedAction,
  type AgentRequest,
  type ModelSelection,
  type OrchestrationV2Notification,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type PersonalAgentAskInput,
  type PersonalAgentConfigureInput,
  type PersonalAgentEnableAutomaticallyInput,
  type PersonalAgentPermissions,
  type PersonalAgentSetEnabledInput,
  type PersonalAgentState,
  ProjectId,
} from "@t3tools/contracts";
import type {
  RelayAgentColleague,
  RelayAgentDelivery,
  RelayAgentSyncResponse,
} from "@t3tools/contracts/relay";
import { subagentResultForRun } from "@t3tools/provider-core/server/subagentProjection";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import {
  AgentChannelSignals,
  agentChannelStep,
  agentWorkKey,
  handledRequestOf,
  makeAgentChannelOps,
  parseAgentWorkKey,
  type HandledRequest,
} from "../fwai/agentMessages/AgentChannelLocal.ts";
import { fwaiServerFeatureOpen } from "../fwai/fwaiFeatureGate.ts";
import * as RelayMessageChannel from "../fwai/relayMessages/RelayMessageChannel.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ThreadShareService from "../threadShare/ThreadShareService.ts";
import {
  automaticPermissions,
  canRunNow,
  finishClaim,
  makeApplyCurrentSettings,
} from "./automaticSetup.ts";
import {
  assignmentText,
  canEnforceReadOnlyTriage,
  colleagueGrants,
  confinesReadsToGrantedPaths,
  isRequestThreadId,
  requestIdOfThread,
  requestThreadId,
  requesterWakeText,
  triagePrompt,
  accessGrantedPrompt,
  workResultPrompt,
  workThreadId,
} from "./personalAgentPolicy.ts";
import * as PersonalAgentRelay from "./PersonalAgentRelay.ts";
import * as PersonalAgentScope from "./PersonalAgentScope.ts";
import * as PersonalAgentStore from "./PersonalAgentStore.ts";

/** Where the agent thread and its folder come from; the real one creates a managed project. */
export class PersonalAgentWorkspace extends Context.Service<
  PersonalAgentWorkspace,
  {
    /** Creates the agent's project and folder with its instructions, memory and notes. */
    readonly createProject: Effect.Effect<
      { readonly projectId: ProjectId; readonly directory: string },
      PersonalAgentError
    >;
    /** Adds what an older agent's folder lacks, keeping the owner's own text. */
    readonly upgradeFiles: (directory: string) => Effect.Effect<void>;
    /** COLLEAGUES.md for a request's prompt, capped; null when it holds nothing of the owner's. */
    readonly colleagueNotes: (directory: string) => Effect.Effect<string | null>;
    readonly projectExists: (projectId: string) => Effect.Effect<boolean>;
  }
>()("t3/personalAgent/PersonalAgentService/PersonalAgentWorkspace") {}

/** One `PersonalAgentService` behind the RPCs, the MCP tools and the relay route (#22). */
export class PersonalAgentService extends Context.Service<
  PersonalAgentService,
  {
    readonly getState: Effect.Effect<PersonalAgentState>;
    readonly setEnabled: (
      input: PersonalAgentSetEnabledInput,
    ) => Effect.Effect<PersonalAgentState, PersonalAgentError>;
    /**
     * Turns the agent on here only if the account has none and its owner never turned it
     * off; refused, it changes nothing and returns the state as it is.
     */
    readonly enableAutomatically: (
      input: PersonalAgentEnableAutomaticallyInput,
    ) => Effect.Effect<PersonalAgentState, PersonalAgentError>;
    readonly configure: (
      input: PersonalAgentConfigureInput,
    ) => Effect.Effect<PersonalAgentState, PersonalAgentError>;
    readonly setPermissions: (
      permissions: PersonalAgentPermissions,
    ) => Effect.Effect<PersonalAgentState, PersonalAgentError>;
    readonly ask: (input: PersonalAgentAskInput) => Effect.Effect<AgentRequest, PersonalAgentError>;
    /** Colleagues the owner can ask now, so an agent can turn a name into an account id. */
    readonly colleagues: (
      callerThreadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<RelayAgentColleague>, PersonalAgentError>;
    readonly isAgentThread: (threadId: string) => Effect.Effect<boolean>;
    /** A colleague request's isolated thread (#45): read-only, its own tools only. */
    readonly isRequestThread: (threadId: string) => boolean;
    /** Open requests for the agent thread to work on. */
    readonly inbox: (
      callerThreadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<AgentRequest>, PersonalAgentError>;
    /**
     * The request thread's proposal. Code decides it against the owner's grants (#45): auto runs
     * at once, ask fills the approval card, deny is refused.
     */
    readonly propose: (input: {
      readonly callerThreadId: ThreadId;
      readonly requestId: string;
      readonly proposal: Omit<AgentProposal, "proposedAt">;
    }) => Effect.Effect<ProposeOutcome, PersonalAgentError>;
    /** Threads the request's approved needs let it read. */
    readonly listThreads: (
      callerThreadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<PersonalAgentScope.ScopedThread>, PersonalAgentError>;
    readonly readThread: (
      callerThreadId: ThreadId,
      threadId: string,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly role: "user" | "assistant"; readonly text: string }>,
      PersonalAgentError
    >;
    /**
     * One of the same sender's earlier requests, listed for the caller's request by the relay;
     * any other id is refused, so a request thread never reads another colleague's history.
     */
    readonly readPriorRequest: (
      callerThreadId: ThreadId,
      requestId: string,
    ) => Effect.Effect<PriorRequestDetail, PersonalAgentError>;
    readonly receive: (delivery: RelayAgentDelivery) => Effect.Effect<void>;
    readonly sync: Effect.Effect<void>;
    /** On the message channel: one pass over what the handled and asked requests need. */
    readonly channelWork: Effect.Effect<void>;
    /** On the message channel: tells the relay what this computer holds. */
    readonly channelReport: Effect.Effect<void>;
    /** Returns a dispatched action's result once its run ends. */
    readonly onRunUpdated: (threadId: ThreadId, run: OrchestrationV2Run) => Effect.Effect<void>;
  }
>()("t3/personalAgent/PersonalAgentService") {}

export interface PriorRequestDetail {
  readonly requestId: string;
  readonly createdAt: string;
  readonly status: string;
  readonly summary: string | null;
  readonly body: string;
  readonly context: string | null;
  readonly reply: string | null;
  readonly declineReason: string | null;
}

const AGENT_TASK_PREFIX = "agent:";
const isCommandIdConflict = Schema.is(Orchestrator.OrchestratorCommandIdConflictError);
const isCommandPreviouslyRejected = Schema.is(
  Orchestrator.OrchestratorCommandPreviouslyRejectedError,
);
/** Scopes kept for request threads; older requests have long closed. */
const MAX_REQUEST_SCOPES = 100;
const THREAD_READ_MESSAGES = 30;
const THREAD_READ_MESSAGE_CHARS = 2_000;

export interface ProposeOutcome {
  /** `granted`: access given, a new message resumes the thread. `running`: approved by rules. */
  readonly outcome: "awaiting_owner" | "granted" | "running";
  readonly requestId: string;
}

/** Origins kept for replies to land in; older requests fall back to the agent thread. */
const MAX_ASK_ORIGINS = 100;
const AGENT_TITLE = "Personal agent";

const isTerminalRun = (run: Pick<OrchestrationV2Run, "status">) =>
  run.status === "completed" ||
  run.status === "failed" ||
  run.status === "interrupted" ||
  run.status === "cancelled" ||
  run.status === "rolled_back";

/** The request (its work key) a dispatched run works for, from its link task's synthetic group id. */
const agentRequestIdOfRun = (run: Pick<OrchestrationV2Run, "linkTask">): string | null =>
  run.linkTask?.linkId.startsWith(AGENT_TASK_PREFIX) === true
    ? run.linkTask.linkId.slice(AGENT_TASK_PREFIX.length)
    : null;

const fail = (reason: PersonalAgentError["reason"], detail?: string) =>
  new PersonalAgentError({ reason, ...(detail === undefined ? {} : { detail }) });

/** The relay's refusal of an `agent.ask`, as `/ask` reports it. */
const askRefusalReason = (code: string): PersonalAgentError["reason"] => {
  switch (code) {
    case "unknown_account":
    case "not_authorized":
    case "no_agent":
    case "blocked":
    case "rate_limited":
      return code;
    case "unsupported":
      return "relay_unavailable";
    default:
      return "invalid";
  }
};

const askRefusalMessage = (code: string) => fail(askRefusalReason(code)).message;

/** A colleague as the environment can name them; clients show the username. */
const accountLabel = (accountId: string) => `a colleague (account ${accountId})`;

const make = Effect.gen(function* () {
  const store = yield* PersonalAgentStore.PersonalAgentStore;
  const relay = yield* PersonalAgentRelay.PersonalAgentRelay;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const workspace = yield* PersonalAgentWorkspace;
  const shares = yield* ThreadShareService.ThreadShareService;
  const lastSync = yield* Ref.make<RelayAgentSyncResponse | null>(null);
  const relayLinked = yield* Ref.make(false);
  const handling = yield* Semaphore.make(1);
  const switching = yield* Semaphore.make(1);
  /** Held while a claim's thread is made, so a model chosen meanwhile applies on top of it. */
  const settingUp = yield* Semaphore.make(1);
  const crypto = yield* SecureRandom.SecureRandom;
  const applyCurrentSettings = yield* makeApplyCurrentSettings;
  const scope = yield* PersonalAgentScope.PersonalAgentScope;

  const environmentId = environment.getEnvironmentId;

  // fwai: the message channel. Without it, or with its stage closed, every request takes the old
  // path, where the relay is the record.
  const makeChannel = Effect.fn("PersonalAgentService.makeChannel")(function* () {
    if (!(yield* fwaiServerFeatureOpen("agentMessages"))) return null;
    const channel = yield* Effect.serviceOption(RelayMessageChannel.RelayMessageChannel);
    const binding = yield* Effect.serviceOption(RelayMessageChannel.RelayMessageBinding);
    const signals = yield* Effect.serviceOption(AgentChannelSignals);
    const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
    if (
      Option.isNone(channel) ||
      Option.isNone(binding) ||
      Option.isNone(signals) ||
      Option.isNone(sql)
    ) {
      return null;
    }
    const account = binding.value.peek.pipe(Effect.map((current) => current?.accountId ?? null));
    return {
      channel: channel.value,
      signals: signals.value,
      account,
      ops: makeAgentChannelOps({
        sql: sql.value,
        account,
        environmentId,
        signals: signals.value,
        uuid: crypto.uuidV4().pipe(Effect.orDie),
        send: channel.value.send,
      }),
    };
  });
  const channelOps = yield* makeChannel();

  /**
   * Which way the account's requests go now. Until the relay answers this start's report, an
   * account saved on the channel keeps working from its rows; any other is on neither, so the
   * old sync waits for the answer.
   */
  const pathNow = Effect.gen(function* () {
    if (channelOps === null) return "old" as const;
    const accountId = yield* channelOps.account;
    if (accountId === null) return "old" as const;
    const current = yield* Ref.get(channelOps.signals.path);
    if (current.accountId === accountId && current.path !== "unknown") return current.path;
    const saved = yield* channelOps.ops.savedPath().pipe(Effect.orElseSucceed(() => null));
    if (saved !== "channel") return "unknown" as const;
    // An answer that landed meanwhile wins over the saved path.
    return yield* Ref.modify(channelOps.signals.path, (now) =>
      now.accountId === accountId && now.path !== "unknown"
        ? [now.path, now]
        : ["channel" as const, { accountId, path: "channel" as const }],
    );
  });
  const onChannel = Effect.map(pathNow, (path) => (path === "channel" ? channelOps : null));

  const recordAgent = (agent: AgentEnvironmentRecord | null) =>
    channelOps === null ? Effect.void : channelOps.ops.setAgentRecord(agent).pipe(Effect.ignore);

  const channelFailure = (cause: { readonly reason: string }) => fail("failed", cause.reason);

  /** The same sender's settled earlier requests; null while the relay cannot be asked. */
  const priorRequests = Effect.fn("PersonalAgentService.priorRequests")(function* (
    requestId: string,
  ) {
    const path = yield* pathNow;
    if (path === "channel") {
      return yield* channelOps!.ops.prior(requestId).pipe(Effect.orElseSucceed(() => null));
    }
    if (path === "unknown") return null;
    return (yield* relay.prior(requestId))?.requests ?? null;
  });

  // An agent made before COLLEAGUES.md existed gets one, and its AGENTS.md if still fwai's default.
  const startConfig = yield* store.get;
  if (startConfig.directory !== null) yield* workspace.upgradeFiles(startConfig.directory);

  const dispatch = (command: OrchestrationV2ServerCommand) =>
    orchestrator.dispatch(command).pipe(Effect.asVoid);

  const threadTitle = (threadId: ThreadId) =>
    orchestrator.getThreadShell(threadId).pipe(
      Effect.map((shell) => shell?.title ?? null),
      Effect.orElseSucceed(() => null),
    );

  const getState = Effect.gen(function* () {
    const config = yield* store.get;
    const synced = yield* Ref.get(lastSync);
    return {
      enabled: config.enabled,
      relayLinked: yield* Ref.get(relayLinked),
      agentEnvironmentId: synced?.agent?.environmentId ?? null,
      threadId: config.threadId,
      projectId: config.projectId,
      providerInstanceId: config.providerInstanceId,
      modelSelection:
        config.threadId === null
          ? null
          : ((yield* orchestrator
              .getThreadShell(config.threadId)
              .pipe(Effect.orElseSucceed(() => null)))?.modelSelection ?? null),
      permissions: config.permissions,
      instructions: config.instructions,
    } satisfies PersonalAgentState;
  });

  const persist = (
    change: (
      config: PersonalAgentStore.PersonalAgentConfig,
    ) => PersonalAgentStore.PersonalAgentConfig,
  ) =>
    store.update(change).pipe(Effect.mapError(() => fail("failed", "Could not save the agent.")));

  /** A message in a thread that does not come from its user. */
  const notice = (input: {
    readonly key: string;
    readonly threadId: ThreadId;
    readonly text: string;
    readonly notification: OrchestrationV2Notification;
  }) =>
    dispatch({
      type: "message.dispatch",
      // Deterministic: the envelope and the sync may both see the same change.
      commandId: CommandId.make(`personal-agent:${input.key}`),
      messageId: MessageId.make(`personal-agent:${input.key}`),
      threadId: input.threadId,
      text: input.text,
      attachments: [],
      notification: input.notification,
      createdBy: "agent",
      creationSource: "server",
      dispatchMode: { type: "queue_after_active" },
    });

  const newAgentThreadId = crypto.uuidV4().pipe(
    Effect.orDie,
    Effect.map((uuid) => ThreadId.make(`personal-agent-${uuid}`)),
  );

  const switchThreadModel = Effect.fn("PersonalAgentService.switchThreadModel")(function* (
    threadId: ThreadId,
    modelSelection: ModelSelection,
  ) {
    yield* dispatch({
      type: "thread.model-selection.set",
      commandId: CommandId.make(
        `personal-agent:model:${yield* crypto.uuidV4().pipe(Effect.orDie)}`,
      ),
      threadId,
      modelSelection,
    }).pipe(Effect.mapError(() => fail("failed", "Could not switch the agent's model.")));
  });

  const ensureThread = Effect.fn("PersonalAgentService.ensureThread")(function* (
    modelSelection: ModelSelection | undefined,
    /** The thread a claim named to the relay; the caller saves it once the setup is done. */
    claimedThreadId?: ThreadId,
  ) {
    let config = yield* store.get;
    if (config.projectId === null || !(yield* workspace.projectExists(config.projectId))) {
      const created = yield* workspace.createProject;
      config = yield* persist((current) => ({
        ...current,
        projectId: created.projectId,
        directory: created.directory,
        threadId: null,
      }));
    } else if (config.directory !== null) {
      yield* workspace.upgradeFiles(config.directory);
    }
    const existing = claimedThreadId ?? config.threadId;
    if (existing !== null && (yield* liveShell(existing)) !== null) return existing;
    if (modelSelection === undefined) {
      return yield* fail("invalid", "Choose the model the personal agent runs on.");
    }
    const threadId = claimedThreadId ?? (yield* newAgentThreadId);
    yield* dispatch({
      type: "thread.create",
      commandId: CommandId.make(`personal-agent:create:${threadId}`),
      threadId,
      projectId: config.projectId!,
      title: AGENT_TITLE,
      modelSelection,
      // The runtime policy holds every turn read-only regardless (PersonalAgentRuntimePolicy).
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "server",
    }).pipe(Effect.mapError(() => fail("failed", "Could not create the agent thread.")));
    yield* dispatch({
      type: "thread.auto-settle.set",
      commandId: CommandId.make(`personal-agent:no-settle:${threadId}`),
      threadId,
      enabled: false,
    }).pipe(Effect.ignore);
    if (claimedThreadId === undefined) yield* persist((current) => ({ ...current, threadId }));
    return threadId;
  });

  /**
   * Changes the agent one at a time, reads the relay again before the next change may start, and
   * then handles what the relay had waiting.
   */
  const changing = <E>(change: Effect.Effect<void, E>) =>
    switching
      .withPermits(1)(change.pipe(Effect.andThen(reconcile)))
      .pipe(Effect.flatMap(handleSynced), Effect.andThen(getState));

  const dropClaim = persist((config) => ({ ...config, claim: null }));

  const setEnabled: PersonalAgentService["Service"]["setEnabled"] = Effect.fn(
    "PersonalAgentService.setEnabled",
  )(function* (input) {
    if (!input.enabled) {
      const response = yield* relay.setAgent({ enabled: false });
      if (response === null) return yield* fail("relay_unavailable");
      yield* recordAgent(response.agent);
      yield* persist((config) => ({ ...config, enabled: false, claim: null }));
      return;
    }
    const config = yield* store.get;
    const instanceId = input.modelSelection?.instanceId ?? config.providerInstanceId;
    const instance = instanceId === null ? undefined : yield* registry.getInstance(instanceId);
    if (instance === undefined) {
      return yield* fail("invalid", "Choose the model the personal agent runs on.");
    }
    if (!canEnforceReadOnlyTriage(instance.driverKind)) {
      return yield* fail("provider_not_read_only");
    }
    const threadId = yield* ensureThread(input.modelSelection);
    // Dropped before the relay names this thread, or a crash would leave a claim that matches it.
    if (config.claim !== null) yield* dropClaim;
    const response = yield* relay.setAgent({ enabled: true, threadId });
    if (response === null) return yield* fail("relay_unavailable");
    yield* recordAgent(response.agent);
    yield* persist((current) => ({
      ...current,
      enabled: response.agent?.environmentId !== undefined,
      providerInstanceId: instance.instanceId,
    }));
  }, changing);

  /** Gives a claim back; the relay ignores it once the agent is another thread's. */
  const release = Effect.fn("PersonalAgentService.release")(function* (threadId: ThreadId) {
    const released = yield* relay.setAgent({ enabled: false, setupFailed: true, threadId });
    if (released === null) return yield* fail("relay_unavailable");
    yield* recordAgent(released.agent);
    yield* Ref.update(lastSync, (synced) => synced && { ...synced, agent: released.agent });
  });

  /** The local half of a claim, wherever an earlier attempt stopped. */
  const setUp = Effect.fn("PersonalAgentService.setUp")(function* ({
    threadId,
    modelSelection,
  }: PersonalAgentStore.PersonalAgentClaim) {
    if ((yield* registry.getInstance(modelSelection.instanceId)) === undefined) {
      return yield* fail("invalid", "That provider is not available.");
    }
    yield* ensureThread(modelSelection, threadId);
    const running = (yield* liveShell(threadId))?.modelSelection;
    if (
      running?.instanceId !== modelSelection.instanceId ||
      running.model !== modelSelection.model
    ) {
      yield* switchThreadModel(threadId, modelSelection);
    }
    yield* persist(finishClaim);
  });

  /**
   * The relay names this environment for the stored claim: finishes its setup or gives it back. A
   * give-back the relay did not confirm keeps the claim, so the next attempt or sync settles it.
   */
  const settleClaim = Effect.gen(function* () {
    const { claim } = yield* store.get;
    if (claim !== null) yield* setUp(claim);
  }).pipe(
    settingUp.withPermits(1),
    Effect.catch(
      Effect.fnUntraced(function* (error) {
        const { claim } = yield* store.get;
        if (claim !== null) yield* release(claim.threadId);
        yield* dropClaim;
        return yield* error;
      }),
    ),
    Effect.withSpan("PersonalAgentService.settleClaim"),
  );

  const claimAndSetUp = Effect.fn("PersonalAgentService.claimAndSetUp")(function* (
    modelSelection: ModelSelection,
  ) {
    // Settles what an earlier attempt left, and learns who has the agent now.
    if ((yield* reconcile) === null) return yield* fail("relay_unavailable");
    if ((yield* Ref.get(lastSync))?.agent !== null) return;
    const config = yield* store.get;
    const live = config.threadId !== null && (yield* liveShell(config.threadId)) !== null;
    const threadId = live ? config.threadId! : yield* newAgentThreadId;
    const claim = { threadId, modelSelection, permissions: automaticPermissions(config) };
    yield* persist((current) => ({ ...current, claim }));
    const answer = yield* relay.claimAgent({ threadId });
    // It may have been granted all the same, so the claim stays for the next sync to settle.
    if (answer === null) return yield* fail("relay_unavailable");
    yield* recordAgent(answer.agent);
    yield* answer.claimed ? settleClaim : dropClaim;
  });

  const enableAutomatically: PersonalAgentService["Service"]["enableAutomatically"] = Effect.fn(
    "PersonalAgentService.enableAutomatically",
  )(function* ({ modelSelections }) {
    yield* applyCurrentSettings.pipe(
      Effect.mapError(() => fail("failed", "Could not read the settings.")),
    );
    for (const modelSelection of modelSelections) {
      const instance = yield* registry.getInstance(modelSelection.instanceId);
      if (instance === undefined) continue;
      if (!confinesReadsToGrantedPaths(instance.driverKind)) {
        return yield* fail("provider_not_read_only");
      }
      if (!(yield* canRunNow(instance))) continue;
      // A client that leaves must not stop it halfway.
      return yield* changing(claimAndSetUp(modelSelection).pipe(Effect.uninterruptible));
    }
    return yield* fail("invalid", "No provider that can run the agent is available.");
  });

  /** The owner switches the agent's model or edits their instructions; both apply to the next turn. */
  const configure: PersonalAgentService["Service"]["configure"] = Effect.fn(
    "PersonalAgentService.configure",
  )(function* (input) {
    if (input.modelSelection !== undefined) {
      const instance = yield* registry.getInstance(input.modelSelection.instanceId);
      if (instance === undefined) return yield* fail("invalid", "That provider is not available.");
      if (!canEnforceReadOnlyTriage(instance.driverKind)) {
        return yield* fail("provider_not_read_only");
      }
      const config = yield* store.get;
      if (config.threadId !== null) {
        yield* switchThreadModel(config.threadId, input.modelSelection);
      }
      const { modelSelection } = input;
      yield* persist((current) => ({
        ...current,
        providerInstanceId: instance.instanceId,
        // The owner's choice wins over the claim's, and keeps the owner's own grants.
        claim: current.claim && { ...current.claim, modelSelection, permissions: null },
      }));
    }
    if (input.instructions !== undefined) {
      const instructions = input.instructions.trim();
      yield* persist((current) => ({ ...current, instructions }));
    }
    const patch = input.permissions;
    if (patch !== undefined) {
      yield* persist((current) => ({
        ...current,
        permissions: { ...current.permissions, ...patch },
        claim: current.claim && {
          ...current.claim,
          permissions: current.claim.permissions && { ...current.claim.permissions, ...patch },
        },
      }));
    }
    return yield* getState;
  }, settingUp.withPermits(1));

  const setPermissions: PersonalAgentService["Service"]["setPermissions"] = Effect.fn(
    "PersonalAgentService.setPermissions",
  )(function* (permissions) {
    yield* persist((config) => ({
      ...config,
      permissions,
      claim: config.claim && { ...config.claim, permissions: null },
    }));
    return yield* getState;
  });

  const colleagues: PersonalAgentService["Service"]["colleagues"] = Effect.fn(
    "PersonalAgentService.colleagues",
  )(function* (callerThreadId) {
    if (isRequestThreadId(callerThreadId)) return yield* fail("not_permitted");
    const response = yield* relay.colleagues;
    if (response === null) return yield* fail("relay_unavailable");
    return response.colleagues;
  });

  /** An agent may name a colleague by username; the relay only takes account ids. */
  const resolveAccount = Effect.fn("PersonalAgentService.resolveAccount")(function* (to: string) {
    const known = (yield* relay.colleagues)?.colleagues ?? [];
    if (known.some((colleague) => colleague.accountId === to)) return to;
    const name = to.replace(/^@/u, "").toLowerCase();
    return known.find((colleague) => colleague.username?.toLowerCase() === name)?.accountId ?? to;
  });

  const ask: PersonalAgentService["Service"]["ask"] = Effect.fn("PersonalAgentService.ask")(
    function* (input) {
      if (isRequestThreadId(input.threadId)) {
        // A request instance forwards through its owner's decision, never by itself.
        return yield* fail("not_permitted", "Propose a forward instead; your user decides.");
      }
      // Asked outside any thread (a new window that never started): the asker's own agent
      // window sends it and receives the reply. Without one, the reply opens a thread later.
      const config = yield* store.get;
      const fromThreadId =
        (yield* liveShell(input.threadId)) === null &&
        config.threadId !== null &&
        (yield* liveShell(config.threadId)) !== null
          ? config.threadId
          : input.threadId;
      const toAccountId = yield* resolveAccount(input.toAccountId);
      const title = (yield* threadTitle(fromThreadId)) ?? "";
      const via = yield* onChannel;
      const request = yield* via === null
        ? Effect.gen(function* () {
            const response = yield* relay.create({
              toAccountId,
              body: input.body,
              ...(input.context === undefined ? {} : { context: input.context }),
              threadId: fromThreadId,
              threadTitle: title,
            });
            if (response === null) return yield* fail("relay_unavailable");
            if (response.outcome !== "created" || response.request === undefined) {
              return yield* fail(response.outcome === "created" ? "failed" : response.outcome);
            }
            return response.request;
          })
        : Effect.gen(function* () {
            // Written with its message: it goes once this computer is online, if not now.
            const asked = yield* via.ops
              .ask({
                id: `areq_${yield* crypto.uuidV4().pipe(Effect.orDie)}`,
                toAccountId,
                body: input.body,
                context: input.context ?? null,
                threadId: fromThreadId,
                threadTitle: title,
                environmentId: yield* environmentId,
              })
              .pipe(Effect.mapError(() => fail("relay_unavailable")));
            if (asked.refused !== null) return yield* fail(askRefusalReason(asked.refused));
            return asked.request;
          });
      const origin = input.origin;
      if (origin !== undefined) {
        const requestId = request.id;
        yield* store
          .update((config) => ({
            ...config,
            askOrigins: [...config.askOrigins, { requestId, origin }].slice(-MAX_ASK_ORIGINS),
          }))
          .pipe(Effect.ignore);
      }
      return request;
    },
  );

  const isAgentThread = (threadId: string) =>
    store.get.pipe(
      Effect.map((config) => config.threadId !== null && config.threadId === threadId),
    );

  const requireAgentThread = Effect.fn("PersonalAgentService.requireAgentThread")(function* (
    callerThreadId: ThreadId,
  ) {
    const config = yield* store.get;
    if (config.threadId !== callerThreadId) {
      return yield* fail("not_permitted", "Only the personal agent thread can use this tool.");
    }
    if (!config.enabled) return yield* fail("not_enabled");
    return config;
  });

  /** Only a request's own thread proposes for it, so one colleague's instance never touches another's. */
  const requireRequestThread = Effect.fn("PersonalAgentService.requireRequestThread")(function* (
    callerThreadId: ThreadId,
    requestId: string,
  ) {
    const config = yield* store.get;
    const key = requestIdOfThread(callerThreadId);
    const own = key === null ? null : parseAgentWorkKey(key);
    if (own === null || own.requestId !== requestId) {
      return yield* fail("not_permitted", "Only this request's own thread can propose for it.");
    }
    const via = yield* onChannel;
    if (via !== null) {
      // A thread from before the request went back to pending speaks for nothing now.
      const held = yield* via.ops.handledOf(requestId).pipe(Effect.mapError(channelFailure));
      if (held === null) return yield* fail("not_found", "That request is no longer open.");
      if (held.resetCount !== own.resetCount) {
        return yield* fail("not_permitted", "This request started over; this thread is not its.");
      }
      return { config, key: held.key };
    }
    if (!config.enabled) return yield* fail("not_enabled");
    return { config, key: requestId };
  });

  const inbox: PersonalAgentService["Service"]["inbox"] = Effect.fn("PersonalAgentService.inbox")(
    function* (callerThreadId) {
      yield* requireAgentThread(callerThreadId);
      const path = yield* pathNow;
      if (path === "channel") {
        return (yield* channelOps!.ops.inbox().pipe(Effect.mapError(channelFailure))).map(
          (item) => item.request,
        );
      }
      if (path === "unknown") return yield* fail("relay_unavailable");
      const synced = yield* relay.sync;
      if (synced === null || synced === "unlinked") return yield* fail("relay_unavailable");
      yield* Ref.set(lastSync, synced);
      return synced.inbox;
    },
  );

  /** The owner's grant for an action or need; send and share targets resolve to their project here. */
  const grantFor = Effect.fn("PersonalAgentService.grantFor")(function* (
    item: AgentProposedAction,
    config: PersonalAgentStore.PersonalAgentConfig,
  ) {
    const targetProject =
      item.kind === "send_to_thread" || item.kind === "share_thread"
        ? yield* scope.projectOfThread(item.threadId, config.projectId)
        : null;
    return personalAgentGrantFor(
      colleagueGrants(config.permissions, config.projectId),
      item,
      () => targetProject,
    );
  });

  const approvedNeeds = (config: PersonalAgentStore.PersonalAgentConfig, requestId: string) =>
    config.requestScopes.find((entry) => entry.requestId === requestId)?.needs ?? [];

  /** Records access for a request's thread and resumes it; the next turn runs with that scope. */
  const grantAccess = Effect.fn("PersonalAgentService.grantAccess")(function* (
    requestId: string,
    key: string,
    needs: ReadonlyArray<AgentNeed>,
    approvedBy: "rules" | "owner",
  ) {
    yield* persist((config) => {
      const merged = [...approvedNeeds(config, key), ...needs];
      const unique = merged.filter(
        (need, index) =>
          merged.findIndex(
            (other) => other.kind === need.kind && other.projectId === need.projectId,
          ) === index,
      );
      return {
        ...config,
        requestScopes: [
          ...config.requestScopes.filter((entry) => entry.requestId !== key),
          { requestId: key, needs: unique },
        ].slice(-MAX_REQUEST_SCOPES),
      };
    });
    const titles = new Map<string, string>();
    const current = yield* store.get;
    for (const project of (yield* scope.view(current.permissions, current.projectId)).projects) {
      titles.set(project.id, project.title);
    }
    yield* notice({
      key: `access:${key}:${needs.map((need) => `${need.kind}-${need.projectId}`).join(",")}`,
      threadId: requestThreadId(key),
      text: accessGrantedPrompt({ requestId, granted: needs, titles, approvedBy }),
      notification: {
        source: { kind: "system" },
        outcome: "updated",
        summary: "Access granted for a request",
      },
    }).pipe(Effect.mapError(() => fail("failed", "Could not resume the request.")));
  });

  /** The colleague's own text, read from the relay: the agent's word for it is not trusted. */
  const openRequestBody = Effect.fn("PersonalAgentService.openRequestBody")(function* (
    requestId: string,
  ) {
    const via = yield* onChannel;
    if (via !== null) {
      const held = yield* via.ops.handledOf(requestId).pipe(Effect.mapError(channelFailure));
      if (held === null) return yield* fail("not_found", "That request is no longer open.");
      return held.request.body;
    }
    if ((yield* pathNow) === "unknown") return yield* fail("relay_unavailable");
    const synced = yield* relay.sync;
    if (synced === null || synced === "unlinked") return yield* fail("relay_unavailable");
    const request = synced.inbox.find((candidate) => candidate.id === requestId);
    if (request === undefined) return yield* fail("not_found", "That request is no longer open.");
    return request.body;
  });

  const propose: PersonalAgentService["Service"]["propose"] = Effect.fn(
    "PersonalAgentService.propose",
  )(function* (input) {
    const { config, key } = yield* requireRequestThread(input.callerThreadId, input.requestId);
    const action = input.proposal.action;
    const mode = yield* grantFor(action, config);
    if (mode === "deny") {
      return yield* fail(
        "not_permitted",
        `Your user does not allow "${action.kind}" for that target. Propose something else, or decline and say what would need allowing.`,
      );
    }
    // Suspicious content never runs by rules: a person looks first, whatever the agent reported.
    const suspicious =
      mode === "auto"
        ? flagSuspicious(yield* openRequestBody(input.requestId), input.proposal.suspicious)
        : input.proposal.suspicious;
    const byRules = mode === "auto" && suspicious.length === 0;
    if (byRules && action.kind === "grant_access") {
      yield* grantAccess(input.requestId, key, action.needs, "rules");
      return { outcome: "granted", requestId: input.requestId } satisfies ProposeOutcome;
    }
    const proposal = {
      ...input.proposal,
      suspicious,
      proposedAt: DateTime.formatIso(yield* DateTime.now),
    };
    const via = yield* onChannel;
    if (via !== null) {
      // The record is here: the relay hears of it, and an approval by rules runs once it has.
      yield* via.ops.propose(input.requestId, proposal).pipe(Effect.mapError(channelFailure));
      if (!byRules) return { outcome: "awaiting_owner", requestId: input.requestId };
      yield* via.ops
        .decideByRules(input.requestId, { action, text: input.proposal.draft })
        .pipe(Effect.mapError(channelFailure));
      return { outcome: "running", requestId: input.requestId } satisfies ProposeOutcome;
    }
    const response = yield* relay.propose(input.requestId, proposal);
    if (response === null) return yield* fail("relay_unavailable");
    if (!byRules) return { outcome: "awaiting_owner", requestId: input.requestId };
    const decided = yield* relay.decideByRules(input.requestId, {
      action,
      text: input.proposal.draft,
    });
    if (decided === null) return yield* fail("relay_unavailable");
    return { outcome: "running", requestId: input.requestId } satisfies ProposeOutcome;
  });

  const requireThreadAccess = Effect.fn("PersonalAgentService.requireThreadAccess")(function* (
    callerThreadId: ThreadId,
  ) {
    const key = requestIdOfThread(callerThreadId);
    if (key === null) {
      return yield* fail("not_permitted", "Only a colleague request's thread uses this tool.");
    }
    const config = yield* store.get;
    return approvedNeeds(config, key).flatMap((need) =>
      need.kind === "read_threads" ? [need.projectId] : [],
    );
  });

  const readPriorRequest: PersonalAgentService["Service"]["readPriorRequest"] = Effect.fn(
    "PersonalAgentService.readPriorRequest",
  )(function* (callerThreadId, priorId) {
    const key = requestIdOfThread(callerThreadId);
    if (key === null) {
      return yield* fail("not_permitted", "Only a colleague request's thread uses this tool.");
    }
    const { requestId } = parseAgentWorkKey(key);
    const config = yield* store.get;
    if (!config.permissions.usePriorRequests) {
      return yield* fail("not_permitted", "Your user turned off earlier requests.");
    }
    const requests = yield* priorRequests(requestId);
    if (requests === null) return yield* fail("relay_unavailable");
    const earlier = requests.find((candidate) => candidate.id === priorId.trim());
    if (earlier === undefined) {
      return yield* fail(
        "not_permitted",
        "Only the earlier requests listed for this request can be read.",
      );
    }
    return {
      requestId: earlier.id,
      createdAt: earlier.createdAt,
      status: earlier.status,
      summary: earlier.proposal?.summary ?? null,
      body: earlier.body,
      context: earlier.context,
      reply: earlier.reply?.text ?? null,
      declineReason: earlier.status === "rejected" ? (earlier.decision?.reason ?? null) : null,
    } satisfies PriorRequestDetail;
  });

  const listThreads: PersonalAgentService["Service"]["listThreads"] = Effect.fn(
    "PersonalAgentService.listThreads",
  )(function* (callerThreadId) {
    return yield* scope.listThreads(
      yield* requireThreadAccess(callerThreadId),
      (yield* store.get).projectId,
    );
  });

  const readThread: PersonalAgentService["Service"]["readThread"] = Effect.fn(
    "PersonalAgentService.readThread",
  )(function* (callerThreadId, threadId) {
    const projects = yield* requireThreadAccess(callerThreadId);
    const projectId = yield* scope.projectOfThread(threadId, (yield* store.get).projectId);
    if (projectId === null || !projects.some((id) => id === projectId)) {
      return yield* fail(
        "not_permitted",
        "That thread is outside the access granted for this request. Ask for read_threads on its project with grant_access.",
      );
    }
    const records = yield* orchestrator
      .getThreadRecords(ThreadId.make(threadId), ["messages", "turnItems"])
      .pipe(Effect.mapError(() => fail("not_found")));
    const clip = (text: string) =>
      text.length <= THREAD_READ_MESSAGE_CHARS
        ? text
        : `${text.slice(0, THREAD_READ_MESSAGE_CHARS)}…`;
    const entries = [
      ...records.messages.map((message) => ({
        role: "user" as const,
        text: message.text,
        order: DateTime.toEpochMillis(message.createdAt),
      })),
      ...records.turnItems.flatMap((item) =>
        item.type === "assistant_message" && "text" in item && typeof item.text === "string"
          ? [
              {
                role: "assistant" as const,
                text: item.text,
                order: DateTime.toEpochMillis(item.updatedAt),
              },
            ]
          : [],
      ),
    ]
      .filter((entry) => entry.text.trim() !== "")
      .toSorted((left, right) => left.order - right.order)
      .slice(-THREAD_READ_MESSAGES);
    return entries.map((entry) => ({ role: entry.role, text: clip(entry.text) }));
  });

  const report = (
    request: AgentRequest,
    state: "running" | "done" | "failed",
    detail?: string,
    result?: string,
    replyWithApprovedText?: boolean,
  ) => {
    const payload = {
      state,
      ...(detail === undefined ? {} : { detail }),
      ...(result === undefined ? {} : { result }),
      ...(replyWithApprovedText ? { replyWithApprovedText } : {}),
    };
    return Effect.flatMap(onChannel, (via) =>
      via === null
        ? relay
            .reportExecution(request.id, payload)
            .pipe(Effect.map((response) => response?.request ?? null))
        : via.ops.reportExecution(request.id, payload).pipe(Effect.orElseSucceed(() => null)),
    );
  };

  /** Runs the owner's accepted action through #21's assign path, with the owner's text. */
  const assign = Effect.fn("PersonalAgentService.assign")(function* (
    request: AgentRequest,
    key: string,
    agentThreadId: ThreadId,
    targetThreadId: ThreadId,
  ) {
    const self = yield* environmentId;
    yield* dispatch({
      type: "link_task.assign",
      commandId: CommandId.make(`personal-agent:assign:${key}`),
      // The agent thread has no run waiting on this: its half is not written, and the result
      // comes back through onRunUpdated, not LinkService.
      remote: "requester",
      taskId: NodeId.make(`personal-agent-task:${key}`),
      requester: { environmentId: self, threadId: agentThreadId },
      assignee: { environmentId: self, threadId: targetThreadId },
      task: assignmentText(request),
      link: {
        linkId: LinkGroupId.make(`${AGENT_TASK_PREFIX}${key}`),
        chainId: LinkChainId.make(`${AGENT_TASK_PREFIX}${key}`),
        hop: 1,
        parentTaskId: null,
      },
      sender: {
        threadTitle: AGENT_TITLE,
        projectTitle: AGENT_TITLE,
        purpose: `a request from ${accountLabel(request.from.accountId)} that you approved`,
      },
    });
  });

  const execute = Effect.fn("PersonalAgentService.execute")(function* (
    request: AgentRequest,
    key: string,
    config: PersonalAgentStore.PersonalAgentConfig,
  ) {
    const action = request.decision?.action;
    if (action === undefined || config.threadId === null) return;
    // The owner approved it, so ask is fine; a grant changed to deny since then still stops it.
    if ((yield* grantFor(action, config)) === "deny") {
      yield* report(request, "failed", "Your agent is no longer permitted to do this.");
      return;
    }
    if (action.kind === "grant_access") {
      yield* grantAccess(request.id, key, action.needs, "owner");
      yield* report(request, "done", "Access granted.");
      return;
    }
    // The run's end lands in the request's thread, which nothing made when it was approved
    // without a draft. Made before any other side effect, so a failure leaves nothing half started.
    const requesterThread = ensureRequestThread(request, key, config.threadId!);
    const outcome = yield* Effect.gen(function* () {
      switch (action.kind) {
        case "send_to_thread":
          yield* assign(request, key, yield* requesterThread, action.threadId);
          return { state: "running" as const, detail: "Sent to your thread." };
        case "start_thread": {
          const threadId = workThreadId(key);
          const agent = yield* orchestrator.getThreadShell(config.threadId!);
          if (agent === null)
            return { state: "failed" as const, detail: "The agent thread is gone." };
          // Only opened: nothing for an agent to do, so no turn starts in it.
          const requester = assignmentText(request) === "" ? null : yield* requesterThread;
          yield* dispatch({
            type: "thread.create",
            commandId: CommandId.make(`personal-agent:start:${key}`),
            threadId,
            projectId: action.projectId,
            title:
              action.title ??
              (assignmentText(request).split("\n")[0]?.slice(0, 80) || "Colleague request"),
            modelSelection: agent.modelSelection,
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "server",
          });
          if (requester === null) {
            return { state: "done" as const, detail: "Opened a thread for it.", replied: true };
          }
          yield* assign(request, key, requester, threadId);
          return { state: "running" as const, detail: "Started a thread for it." };
        }
        case "share_thread": {
          // A person's action: the owner approved this exact share on the card.
          yield* shares
            .grant({
              threadId: action.threadId,
              target: {
                kind: "account",
                id: request.from.accountId,
                label: request.from.accountId,
              },
              role: action.role,
            })
            .pipe(
              Effect.catchTags({
                ThreadShareError: (error) =>
                  error.reason === "duplicate" ? Effect.void : Effect.fail(error),
              }),
            );
          return {
            state: "done" as const,
            detail: `Shared the thread as ${action.role}.`,
            replied: true,
          };
        }
        default:
          return null;
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Personal agent action failed", { cause }).pipe(
          Effect.as({ state: "failed" as const, detail: "The action could not run." }),
        ),
      ),
    );
    if (outcome === null) return;
    // Done with nothing to report: the text the owner approved goes to the colleague as is.
    const replyNow =
      "replied" in outcome && outcome.replied === true && request.decision!.text.trim() !== "";
    const updated = yield* report(request, outcome.state, outcome.detail, undefined, replyNow);
    if (updated !== null && updated.status === "accepted" && outcome.state !== "running") {
      yield* draftReply(updated, key, config);
    }
  });

  /** After the work, the agent drafts the answer; the owner approves it again. */
  const draftReply = Effect.fn("PersonalAgentService.draftReply")(
    function* (request: AgentRequest, key: string, config: PersonalAgentStore.PersonalAgentConfig) {
      if (config.threadId === null) return;
      // Approved without a draft, nothing triaged it, so its thread may not exist yet.
      const threadId = yield* ensureRequestThread(request, key, config.threadId);
      const { runs } = yield* orchestrator
        .getThreadRecords(threadId, ["runs"])
        .pipe(Effect.orElseSucceed(() => ({ runs: [] as ReadonlyArray<OrchestrationV2Run> })));
      const pathsEnforced = yield* agentConfinesReads(config);
      const send = (noticeKey: string) =>
        notice({
          key: noticeKey,
          threadId,
          text: workResultPrompt({
            request,
            fromLabel: accountLabel(request.from.accountId),
            instructions: config.instructions,
            pathsEnforced,
            agentDirectory: config.directory,
            triaged: runs.length > 0,
          }),
          notification: {
            source: { kind: "system" },
            outcome: request.execution?.state === "failed" ? "failed" : "completed",
            summary: "Approved work finished; drafting the answer",
          },
        });
      yield* send(`result:${key}`).pipe(
        // Sent before that thread existed, the first id holds a rejection: it never drafted.
        Effect.catchIf(isCommandPreviouslyRejected, () => send(`result-again:${key}`)),
      );
    },
    (effect, request) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Personal agent could not draft the answer", {
            requestId: request.id,
            cause,
          }),
        ),
      ),
  );

  /** A hidden thread in the agent's project, on the agent window's model, for this request only. */
  const ensureRequestThread = Effect.fn("PersonalAgentService.ensureRequestThread")(function* (
    request: AgentRequest,
    key: string,
    agentThreadId: ThreadId,
  ) {
    const threadId = requestThreadId(key);
    if ((yield* liveShell(threadId)) !== null) return threadId;
    const agent = yield* orchestrator.getThreadShell(agentThreadId);
    const config = yield* store.get;
    if (agent === null || config.projectId === null) {
      return yield* Effect.die(new Error("The personal agent thread is gone."));
    }
    yield* dispatch({
      type: "thread.create",
      commandId: CommandId.make(`personal-agent:request-thread:${key}`),
      threadId,
      projectId: config.projectId,
      title: `Request ${request.id}`,
      modelSelection: agent.modelSelection,
      // The runtime policy holds every turn read-only regardless (PersonalAgentRuntimePolicy).
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "server",
    });
    yield* dispatch({
      type: "thread.auto-settle.set",
      commandId: CommandId.make(`personal-agent:request-no-settle:${key}`),
      threadId,
      enabled: false,
    }).pipe(Effect.ignore);
    return threadId;
  });

  const agentConfinesReads = (config: PersonalAgentStore.PersonalAgentConfig) =>
    config.providerInstanceId === null
      ? Effect.succeed(false)
      : registry
          .getInstance(config.providerInstanceId)
          .pipe(
            Effect.map(
              (instance) =>
                instance !== undefined && confinesReadsToGrantedPaths(instance.driverKind),
            ),
          );

  /**
   * The owner decided without the agent (answered, rejected, forwarded) or the request closed: its
   * triage or drafting turn, running or queued, has nothing left to do.
   */
  const stopAgentWork = Effect.fn("PersonalAgentService.stopAgentWork")(function* (
    key: string,
    agentThreadId: ThreadId,
  ) {
    const messageIds = new Set([
      `personal-agent:triage:${key}`,
      `personal-agent:result:${key}`,
      `personal-agent:result-again:${key}`,
    ]);
    const { runs } = yield* orchestrator.getThreadRecords(agentThreadId, ["runs"]);
    for (const run of runs) {
      if (!messageIds.has(run.userMessageId) || isTerminalRun(run)) continue;
      const commandId = CommandId.make(`personal-agent:stop:${key}:${run.id}`);
      yield* dispatch(
        run.status === "queued"
          ? { type: "queued-run.cancel", commandId, threadId: agentThreadId, runId: run.id }
          : {
              type: "run.interrupt",
              commandId,
              threadId: agentThreadId,
              runId: run.id,
              reason: "The request was already decided",
            },
      ).pipe(Effect.ignore);
    }
  });

  /**
   * What a request to this account's agent needs next. On the channel, `held` is how this computer
   * holds it: its work key, and whether the relay accepted the approval it carries.
   */
  const handleInbox = Effect.fn("PersonalAgentService.handleInbox")(function* (
    request: AgentRequest,
    held?: HandledRequest,
  ) {
    const key = held?.key ?? request.id;
    const config = yield* store.get;
    if (config.threadId === null) return;
    if (!isAgentRequestOpen(request.status)) {
      yield* stopAgentWork(key, requestThreadId(key));
      return;
    }
    if (held !== undefined) {
      // On the channel the request is this computer's to finish; being on only decides triage.
      switch (agentChannelStep(held, config.enabled)) {
        case "triage":
          return yield* triage(request, key, config);
        case "execute":
          if (held.fromOldPath && held.resetCount > 0 && (yield* ranUnderFixedIds(request))) {
            yield* report(request, "done", "This ran before the request came to this computer.");
            return;
          }
          return yield* execute(request, key, config);
        case "draft":
          return yield* draftReply(request, key, config);
        case null:
          return;
      }
    }
    if (!config.enabled) return;
    if (request.status === "pending" && request.proposal === null) {
      return yield* triage(request, key, config);
    }
    if (request.status !== "accepted" || request.execution === null) return;
    if (request.execution.state === "pending") {
      yield* execute(request, key, config);
      return;
    }
    const needsDraft =
      request.decision?.action.kind !== "grant_access" &&
      (request.execution.state === "done" || request.execution.state === "failed") &&
      (request.proposal === null || request.proposal.proposedAt < request.execution.updatedAt);
    if (needsDraft) yield* draftReply(request, key, config);
  });

  /** A new request: its own read-only thread drafts the proposal. */
  const triage = Effect.fn("PersonalAgentService.triage")(function* (
    request: AgentRequest,
    key: string,
    config: PersonalAgentStore.PersonalAgentConfig,
  ) {
    if (config.threadId === null) return;
    if ((yield* liveShell(requestThreadId(key))) !== null) {
      // Triaged already, but nothing reached the card (the proposal call failed, or the turn
      // ended without one): once its turns are over, ask the request's thread to propose.
      const { runs } = yield* orchestrator
        .getThreadRecords(requestThreadId(key), ["runs"])
        .pipe(Effect.orElseSucceed(() => ({ runs: [] as ReadonlyArray<OrchestrationV2Run> })));
      if (runs.length > 0 && runs.every(isTerminalRun)) {
        yield* notice({
          key: `triage-again:${key}`,
          threadId: requestThreadId(key),
          text: `Request ${request.id} still has no proposal, so your user has nothing to approve. Call fwai_code_agent_propose with requestId "${request.id}" now: grant_access if you need access, otherwise your answer or action.`,
          notification: {
            source: { kind: "system" },
            outcome: "updated",
            summary: "Request still needs a proposal",
          },
        });
      }
      return;
    }
    const triageThreadId = yield* ensureRequestThread(request, key, config.threadId);
    yield* notice({
      key: `triage:${key}`,
      threadId: triageThreadId,
      text: triagePrompt({
        request,
        prior: config.permissions.usePriorRequests
          ? ((yield* priorRequests(request.id)) ?? [])
          : [],
        fromLabel: accountLabel(request.from.accountId),
        permissions: config.permissions,
        view: yield* scope.view(config.permissions, config.projectId),
        instructions: config.instructions,
        colleagueNotes:
          config.permissions.readMemory && config.directory !== null
            ? yield* workspace.colleagueNotes(config.directory)
            : null,
        pathsEnforced: yield* agentConfinesReads(config),
        agentDirectory: config.directory,
      }),
      notification: {
        source: { kind: "system" },
        outcome: "updated",
        summary: "New request to triage",
      },
    });
  });

  /**
   * An approval this computer took over from the old path, its reset count already above zero: an
   * older version here may have run it under the request's plain ids, which the reset-count ids
   * would otherwise run a second time.
   */
  const ranUnderFixedIds = Effect.fn("PersonalAgentService.ranUnderFixedIds")(function* (
    request: AgentRequest,
  ) {
    const action = request.decision?.action;
    if (action === undefined) return false;
    if (action.kind === "start_thread") {
      return (yield* liveShell(workThreadId(request.id))) !== null;
    }
    if (action.kind === "send_to_thread") {
      const { runs } = yield* orchestrator
        .getThreadRecords(action.threadId, ["runs"])
        .pipe(Effect.orElseSucceed(() => ({ runs: [] as ReadonlyArray<OrchestrationV2Run> })));
      return runs.some((run) => run.linkTask?.linkId === `${AGENT_TASK_PREFIX}${request.id}`);
    }
    return false;
  });

  const WAKE_STATUSES = new Set(["replied", "rejected", "expired"]);

  const liveShell = (threadId: ThreadId) =>
    orchestrator.getThreadShell(threadId).pipe(
      Effect.map((shell) =>
        shell !== null && shell.deletedAt === null && shell.archivedAt === null ? shell : null,
      ),
      Effect.orElseSucceed(() => null),
    );

  /**
   * Where an outcome lands: the asking thread; when that is gone (a draft that never started,
   * archived, deleted), the requester's own agent thread, which relays it; without one, a new
   * thread in the project the request was sent from.
   */
  const outcomeThread = Effect.fn("PersonalAgentService.outcomeThread")(function* (
    request: AgentRequest,
  ) {
    if ((yield* liveShell(request.from.threadId)) !== null) {
      return { threadId: request.from.threadId, relayed: false } as const;
    }
    const config = yield* store.get;
    if (config.threadId !== null && (yield* liveShell(config.threadId)) !== null) {
      return { threadId: config.threadId, relayed: true } as const;
    }
    const origin = config.askOrigins.find((entry) => entry.requestId === request.id)?.origin;
    if (origin === undefined) return null;
    const threadId = ThreadId.make(`agent-reply-${request.id}`);
    if ((yield* liveShell(threadId)) === null) {
      yield* dispatch({
        type: "thread.create",
        commandId: CommandId.make(`personal-agent:reply-thread:${request.id}`),
        threadId,
        projectId: origin.projectId,
        title: `Ask ${accountLabel(request.toAccountId)}: ${request.body.split("\n")[0]?.slice(0, 60) ?? ""}`,
        modelSelection: origin.modelSelection,
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "server",
      });
    }
    return { threadId, relayed: true } as const;
  });

  const handleOutbox = Effect.fn("PersonalAgentService.handleOutbox")(function* (
    request: AgentRequest,
  ) {
    if (!WAKE_STATUSES.has(request.status)) return;
    const target = yield* outcomeThread(request);
    if (target === null) {
      yield* Effect.logWarning("Personal agent reply has nowhere to land", {
        requestId: request.id,
      });
      return;
    }
    // Wakes the receiving thread once per outcome, like a link task result.
    yield* notice({
      key: `wake:${request.id}:${request.status}`,
      threadId: target.threadId,
      text: requesterWakeText({
        request,
        toLabel: accountLabel(request.toAccountId),
        relayed: target.relayed,
      }),
      notification: {
        source: { kind: "system" },
        outcome:
          request.status === "replied"
            ? "completed"
            : request.status === "expired"
              ? "cancelled"
              : "failed",
        summary:
          request.status === "replied"
            ? "A colleague's agent answered"
            : request.status === "expired"
              ? "Your request expired"
              : "A colleague declined your request",
      },
    });
  });

  /** `inbox`: a request to this account's agent. `outbox`: one sent from this environment. */
  const handle = (role: "inbox" | "outbox", request: AgentRequest) =>
    handling
      .withPermits(1)(role === "inbox" ? handleInbox(request) : handleOutbox(request))
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Personal agent could not handle a request", {
            requestId: request.id,
            cause,
          }),
        ),
      );

  /** Takes over who has the agent, as the relay said it. */
  const takeOver = Effect.fn("PersonalAgentService.takeOver")(function* (
    synced: RelayAgentSyncResponse,
  ) {
    yield* Ref.set(lastSync, synced);
    const { agent } = synced;
    const isAgentEnvironment = agent?.environmentId === (yield* environmentId);
    const { claim } = yield* store.get;
    if (isAgentEnvironment && claim?.threadId === agent.threadId) {
      yield* settleClaim.pipe(Effect.uninterruptible);
    } else {
      if (claim !== null) yield* dropClaim;
      // Nothing was ever set up here: a claim whose answer got lost, and nothing to finish it with.
      if (isAgentEnvironment && (yield* store.get).threadId === null) {
        yield* release(agent.threadId);
      }
    }
    // Turned on elsewhere: this environment stops taking requests; its thread stays as history.
    // Named by the relay without a thread here, nothing could take one.
    const config = yield* store.get;
    const enabled = isAgentEnvironment && config.threadId !== null;
    if (config.enabled !== enabled) yield* persist((current) => ({ ...current, enabled }));
  });

  /** Takes over who the relay says has the agent; null while it cannot be asked. */
  const reconcile = Effect.gen(function* () {
    const path = yield* pathNow;
    if (path !== "old") {
      // On the channel the relay says who has the agent by message; nothing is read from it here.
      yield* Ref.set(relayLinked, true);
      const agent =
        path === "channel"
          ? yield* channelOps!.ops.agentRecord().pipe(Effect.orElseSucceed(() => undefined))
          : undefined;
      const synced: RelayAgentSyncResponse = { agent: agent ?? null, inbox: [], outbox: [] };
      if (agent === undefined) return synced;
      yield* takeOver(synced);
      return synced;
    }
    const synced = yield* relay.sync;
    yield* Ref.set(relayLinked, synced !== null && synced !== "unlinked");
    if (synced === null) return null;
    if (synced === "unlinked") {
      // Removed from the account, so another computer may have the agent. Linked again, the next
      // sync says who does.
      yield* Ref.set(lastSync, null);
      if ((yield* store.get).enabled) yield* persist((current) => ({ ...current, enabled: false }));
      return null;
    }
    yield* takeOver(synced);
    return synced;
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Personal agent sync failed", { cause }).pipe(Effect.as(null)),
    ),
  );

  const handleSynced = Effect.fnUntraced(function* (synced: RelayAgentSyncResponse | null) {
    for (const request of synced?.outbox ?? []) yield* handle("outbox", request);
    for (const request of synced?.inbox ?? []) yield* handle("inbox", request);
  });

  const syncNow = Effect.gen(function* () {
    // The old path only: on the channel, or before the relay answered a report, nothing is read.
    if ((yield* pathNow) !== "old") return;
    yield* switching.withPermits(1)(reconcile).pipe(Effect.flatMap(handleSynced));
  }).pipe(Effect.withSpan("PersonalAgentService.sync"));

  const receive: PersonalAgentService["Service"]["receive"] = Effect.fn(
    "PersonalAgentService.receive",
  )(function* (delivery) {
    // The relay addressed this environment; the kind says in which role. On the channel, what
    // it handles comes by message; a reply still wakes the asking thread.
    if (delivery.kind !== "reply" && (yield* pathNow) !== "old") return;
    yield* handle(delivery.kind === "reply" ? "outbox" : "inbox", delivery.request);
  });

  const onRunUpdated: PersonalAgentService["Service"]["onRunUpdated"] = Effect.fn(
    "PersonalAgentService.onRunUpdated",
  )(
    function* (threadId, run) {
      const key = agentRequestIdOfRun(run);
      if (key === null || !isTerminalRun(run)) return;
      if (yield* orchestrator.restartContinuationPending(run)) return;
      const { requestId, resetCount } = parseAgentWorkKey(key);
      const via = yield* onChannel;
      if (via !== null) {
        // A run from before the request went back to pending says nothing about it now.
        const held = yield* via.ops.handledOf(requestId).pipe(Effect.orElseSucceed(() => null));
        if (held === null || held.resetCount !== resetCount) return;
      }
      const records = yield* orchestrator.getThreadRecords(threadId, ["messages", "turnItems"], {
        messageRoles: ["assistant"],
        messageRunIds: [run.id],
        turnItemRunId: run.id,
        turnItemTypes: ["assistant_message", "error"],
      });
      // No executed-model note: the requester reads this as the reply, not as a subagent result.
      const text = subagentResultForRun({ ...records, providerTurns: [] }, run).text.slice(
        0,
        32_000,
      );
      const payload = {
        state: run.status === "completed" ? ("done" as const) : ("failed" as const),
        detail:
          run.status === "completed" ? "Your thread finished the work." : `The run ${run.status}.`,
        result: text,
      };
      const updated =
        via === null
          ? ((yield* relay.reportExecution(requestId, payload))?.request ?? null)
          : yield* via.ops
              .reportExecution(requestId, payload)
              .pipe(Effect.orElseSucceed(() => null));
      if (updated !== null) yield* draftReply(updated, key, yield* store.get);
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Personal agent could not return a result", { cause }),
    ),
  );

  /** Where a dispatched action's run is, for the scan after a restart. */
  const runOf = Effect.fn("PersonalAgentService.runOf")(function* (held: HandledRequest) {
    const action = held.request.decision?.action;
    const threadId =
      action?.kind === "send_to_thread"
        ? action.threadId
        : action?.kind === "start_thread"
          ? workThreadId(held.key)
          : null;
    if (threadId === null) return null;
    const { runs } = yield* orchestrator
      .getThreadRecords(threadId, ["runs"])
      .pipe(Effect.orElseSucceed(() => ({ runs: [] as ReadonlyArray<OrchestrationV2Run> })));
    const run = runs.find((candidate) => agentRequestIdOfRun(candidate) === held.key);
    return run === undefined ? null : { threadId, run };
  });

  const askRefusedText = (request: AgentRequest | null, code: string) =>
    `Your request could not be sent: ${askRefusalMessage(code)}${
      request === null ? "" : `\n\n> ${request.body.split("\n")[0]?.slice(0, 200) ?? ""}`
    }`;

  /**
   * Whether a wake reached its thread. A command id already used counts: its thread was archived
   * after the first delivery, and no retry can land it.
   */
  const delivered = <E>(effect: Effect.Effect<void, E>) =>
    effect.pipe(
      Effect.as(true),
      Effect.catchCause((cause) => {
        const failure = Cause.findErrorOption(cause);
        const used =
          Option.isSome(failure) &&
          (isCommandIdConflict(failure.value) || isCommandPreviouslyRejected(failure.value));
        return used
          ? Effect.succeed(true)
          : Effect.logWarning("Personal agent could not deliver an outcome", { cause }).pipe(
              Effect.as(false),
            );
      }),
    );

  let scannedRuns = false;
  const channelWork = handling
    .withPermits(1)(
      Effect.gen(function* () {
        const via = yield* onChannel;
        if (via === null) return;
        yield* via.ops.expireDue();
        yield* via.ops.flush();
        yield* switching.withPermits(1)(reconcile);
        const { handling: handled, asked } = yield* via.ops.attention();
        const scan = !scannedRuns;
        scannedRuns = true;
        for (const row of handled) {
          const held = handledRequestOf(row);
          if (row.work.stop === true) {
            yield* stopAgentWork(
              agentWorkKey(row.requestId, row.resetCount),
              requestThreadId(agentWorkKey(row.requestId, row.resetCount)),
            ).pipe(Effect.ignore);
            yield* via.ops.finishWork(row, ["stop"]);
            continue;
          }
          if (!row.open || held === null) continue;
          // A run that ended while this computer was down reports now.
          if (scan && held.request.execution?.state === "running") {
            const found = yield* runOf(held);
            if (found !== null && isTerminalRun(found.run)) {
              yield* onRunUpdated(found.threadId, found.run);
              continue;
            }
          }
          yield* handleInbox(held.request, held).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Personal agent could not handle a request", {
                requestId: row.requestId,
                cause,
              }),
            ),
          );
        }
        for (const row of asked) {
          // Done once it landed, or once its command id was used: kept for the next pass otherwise.
          if (row.work.wake === true && row.request !== null) {
            if (yield* delivered(handleOutbox(row.request))) {
              yield* via.ops.finishWork(row, ["wake"]);
            }
          }
          if (row.work.refused !== undefined) {
            const done =
              row.request === null ||
              (yield* delivered(
                notice({
                  key: `ask-refused:${row.requestId}`,
                  threadId: row.request.from.threadId,
                  text: askRefusedText(row.request, row.work.refused),
                  notification: {
                    source: { kind: "system" },
                    outcome: "failed",
                    summary: "Your request was not sent",
                  },
                }),
              ));
            if (done) yield* via.ops.finishWork(row, ["refused"]);
          }
        }
        yield* via.ops.flush();
        yield* via.ops.prune();
      }),
    )
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Personal agent channel work failed", { cause }),
      ),
      Effect.withSpan("PersonalAgentService.channelWork"),
    );

  const channelReport = Effect.gen(function* () {
    if (channelOps === null) return;
    yield* channelOps.ops.report();
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Personal agent could not report to the relay", { cause }),
    ),
    Effect.withSpan("PersonalAgentService.channelReport"),
  );

  return PersonalAgentService.of({
    getState,
    setEnabled,
    enableAutomatically,
    configure,
    setPermissions,
    ask,
    isAgentThread,
    isRequestThread: isRequestThreadId,
    inbox,
    propose,
    listThreads,
    readPriorRequest,
    colleagues,
    readThread,
    receive,
    sync: syncNow,
    onRunUpdated,
    channelWork,
    channelReport,
  });
});

/** Watches the dispatched runs and catches up with the relay while the server runs. */
const watchers = Effect.gen(function* () {
  const service = yield* PersonalAgentService;
  const eventSink = yield* EventSink.EventSinkV2;
  const afterSequence = yield* eventSink.latestSequence().pipe(Effect.orDie);
  yield* eventSink.stream({ afterSequence, eventType: "run.updated" }).pipe(
    Stream.runForEach((stored) =>
      stored.event.type === "run.updated" && agentRequestIdOfRun(stored.event.payload) !== null
        ? service.onRunUpdated(stored.event.threadId, stored.event.payload)
        : Effect.void,
    ),
    Effect.forkScoped,
  );
  // Requests decided while this environment was offline run once it is back. The old path
  // only: on the message channel the relay pushes, and this does nothing.
  yield* service.sync.pipe(Effect.repeat(Schedule.spaced("2 minutes")), Effect.forkScoped);
  // The message channel: a report at start, on each tunnel reconnect and each new binding (the
  // first binding event comes before this subscribes); work on every change.
  const channel = yield* Effect.serviceOption(RelayMessageChannel.RelayMessageChannel);
  const signals = yield* Effect.serviceOption(AgentChannelSignals);
  if (Option.isSome(channel) && Option.isSome(signals)) {
    yield* Stream.merge(
      channel.value.reconnected,
      Stream.map(channel.value.bindings, () => undefined),
    ).pipe(
      Stream.runForEach(() => service.channelReport),
      Effect.forkScoped,
    );
    yield* signals.value.wakes.pipe(
      Stream.runForEach(() => service.channelWork),
      Effect.forkScoped,
    );
    yield* service.channelReport;
    yield* service.channelWork;
  }
});

export const layer = Layer.effect(PersonalAgentService, make);
export const layerWatchers = Layer.effectDiscard(watchers);
