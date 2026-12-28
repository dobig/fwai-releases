import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type FwaiPermissionId,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import { FWAI_RUN_ON_LOCAL_TOOL } from "@t3tools/shared/fwaiMcpNames";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { McpSchema, type McpServer } from "effect/ai";

import * as FwaiConfirmCards from "../../fwai/confirmCards/FwaiConfirmCards.ts";
import type * as FwaiGatewayAuth from "../../fwaiGateway/FwaiGatewayAuth.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import type { Caller } from "../threadAccess.ts";
import type { FwaiCallerRun } from "./chatBotCaller.ts";
import * as GroupChatGate from "./groupChatGate.ts";
import { ModeCleared, unlessModeCleared } from "./modeCleared.ts";
import { ModeGateWithoutCardsForTests } from "./modeGate.ts";
import { CANNOT_ASK_TEXT, DENIED_TEXT, NO_CARD_TEXT } from "./permissions/modeDecision.ts";

// Every principal's fwai MCP call runs as its modes say (the permissions design §7d), through the
// one gate every tool is registered behind: unasked, after the owner's card, or not at all.

const isToolResult = Schema.is(McpSchema.CallToolResult);
type AddToolOptions = Parameters<McpServer.McpServer["Service"]["addTool"]>[0];

interface FakeThread {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode?: "plan" | "default";
  /** The calling run is stamped unattended: a scheduled task or webhook started it, or its parent. */
  readonly unattended?: boolean;
  readonly deleted?: boolean;
  /** Started by a link paired below full access. */
  readonly linked?: boolean;
}

const THREADS: Record<string, FakeThread> = {
  "thread-supervised": { runtimeMode: "approval-required" },
  "thread-auto": { runtimeMode: "auto" },
  "thread-auto-linked": { runtimeMode: "auto", linked: true },
  "thread-full": { runtimeMode: "full-access" },
  "thread-plan": { runtimeMode: "full-access", interactionMode: "plan" },
  "thread-scheduled": { runtimeMode: "approval-required", unattended: true },
  "thread-scheduled-full": { runtimeMode: "full-access", unattended: true },
  "thread-deleted": { runtimeMode: "full-access", deleted: true },
};

const reads: Array<string> = [];

const projections = {
  getThreadRecords: (threadId: string) => {
    reads.push(threadId);
    const thread = THREADS[threadId];
    if (threadId === "thread-missing") {
      return Effect.fail(
        new ProjectionStore.ProjectionStoreThreadNotFoundError({
          threadId: ThreadId.make(threadId),
        }),
      );
    }
    if (thread === undefined) return Effect.fail("unreadable" as const);
    return Effect.succeed({
      thread: {
        id: threadId,
        projectId: "project-1",
        deletedAt: thread.deleted === true ? "2026-12-01T00:00:00.000Z" : null,
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode ?? "default",
        shares: [],
        ...(thread.linked === true ? { linkOrigin: { access: "auto" } } : {}),
      },
      runs: [
        {
          id: "run-1",
          ordinal: 1,
          status: "running",
          ...(thread.unattended === true ? { unattended: true } : {}),
        },
      ],
    });
  },
} as unknown as ProjectionStore.ProjectionStoreV2["Service"];

const gatewayAuth = (status: "connected" | "disconnected") =>
  Option.some({
    state: Stream.make({ status }),
  } as unknown as FwaiGatewayAuth.FwaiGatewayAuth["Service"]);

const servicesWith = (
  more: Partial<GroupChatGate.GroupChatGateServices> = {},
): GroupChatGate.GroupChatGateServices => ({
  projects: Option.none(),
  deliveries: Option.none(),
  grants: Option.none(),
  scheduleHook: Option.none(),
  fileSystem: Option.none(),
  path: Option.none(),
  schedules: Option.none(),
  projections: Option.some(projections),
  content: Option.none(),
  scheduledTasks: Option.none(),
  ...more,
});

const threadScope = (
  threadId: string,
  options: { readonly subagent?: boolean; readonly fwaiRun?: FwaiCallerRun } = {},
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-1"),
  requestNamespace: "session-1",
  thread: {
    threadId: ThreadId.make(threadId),
    providerSessionId: "session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
    ...(options.subagent === true ? { subagent: true } : {}),
  },
  client: undefined,
  capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
  issuedAt: 1,
  ...(options.fwaiRun === undefined ? {} : { fwaiRun: options.fwaiRun }),
});

const clientScope = (
  access: McpInvocationContext.McpClientCaller["access"],
): McpInvocationContext.McpInvocationScope => ({
  ...threadScope("thread-full"),
  thread: undefined,
  client: { sessionId: "client-1", label: "Cursor", access },
});

type Outcome = FwaiConfirmCards.ConfirmOutcome;

const ok = new McpSchema.CallToolResult({
  isError: false,
  structuredContent: { ok: true },
  content: [{ type: "text", text: "{}" }],
});

/** The handler records whether the gate cleared it, and whether the owner's card did. */
const recordingHandle = (reached: Array<{ readonly confirmed: boolean | undefined }>) => () =>
  Effect.serviceOption(ModeCleared).pipe(
    Effect.map((cleared) => {
      reached.push({ confirmed: Option.getOrUndefined(cleared)?.confirmed });
      return ok;
    }),
  );

interface CallOptions {
  readonly outcome?: Outcome;
  /** No confirm card service, as in a test that builds only part of the server. */
  readonly noCards?: boolean;
  readonly withoutCardsForTests?: boolean;
  readonly services?: GroupChatGate.GroupChatGateServices;
  readonly annotations?: Context.Context<never>;
  readonly handle?: (payload: unknown) => Effect.Effect<unknown, unknown>;
}

/** Calls `name` through the gate; the card, if one is asked, answers `outcome`. */
const call = (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  payload: Record<string, unknown> = {},
  options: CallOptions = {},
) => {
  const asked: Array<FwaiConfirmCards.ConfirmInput> = [];
  const released: Array<string> = [];
  const reached: Array<{ readonly confirmed: boolean | undefined }> = [];
  const cards = {
    confirm: (input: FwaiConfirmCards.ConfirmInput) =>
      Effect.sync(() => {
        asked.push(input);
        return options.outcome ?? "approved";
      }),
    release: (input: FwaiConfirmCards.ConfirmInput) =>
      Effect.sync(() => {
        released.push(input.tool);
      }),
  } as unknown as FwaiConfirmCards.FwaiConfirmCards["Service"];
  const tool = {
    tool: new McpSchema.Tool({ name, inputSchema: { type: "object" } }),
    annotations: options.annotations ?? Context.empty(),
    handle: options.handle ?? recordingHandle(reached),
  } as unknown as AddToolOptions;
  const handled = GroupChatGate.groupChatTool(options.services ?? servicesWith())(tool)
    .handle(payload)
    .pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provideService(ModeGateWithoutCardsForTests, options.withoutCardsForTests === true),
      Effect.provideService(
        McpSchema.McpRequestContext,
        McpSchema.McpRequestContext.of({
          clientId: 1,
          protocolVersion: "2025-06-18",
          clientCapabilities: new McpSchema.ClientCapabilities({}),
        }),
      ),
    );
  return (
    options.noCards === true
      ? handled
      : handled.pipe(Effect.provideService(FwaiConfirmCards.FwaiConfirmCards, cards))
  ).pipe(
    Effect.filterOrElse(isToolResult, () => Effect.die("expected a tool result")),
    Effect.orDie,
    Effect.map((result) => ({
      refused: result.isError === true,
      text: result.content.map((part) => ("text" in part ? part.text : "")).join(""),
      asked: asked.map((input) => input.tool),
      held: asked.map((input) => input.hold === true),
      permissions: asked.map((input) => input.permissions as ReadonlyArray<FwaiPermissionId>),
      released,
      reached,
    })),
  );
};

describe("the run-mode gate", () => {
  it.effect("an owner's environment write below full access asks a card, then runs", () =>
    Effect.gen(function* () {
      const approved = yield* call(threadScope("thread-supervised"), "t3_theme_set");
      expect(approved).toMatchObject({ refused: false, asked: ["t3_theme_set"] });
      // The declaration that once demanded full access leaves the mode to the card.
      expect(approved.reached).toEqual([{ confirmed: true }]);

      const denied = yield* call(
        threadScope("thread-auto"),
        "t3_theme_set",
        {},
        {
          outcome: "denied",
        },
      );
      expect(denied).toMatchObject({ refused: true, text: DENIED_TEXT, reached: [] });

      const waiting = yield* call(
        threadScope("thread-auto"),
        "t3_theme_set",
        {},
        {
          outcome: "pending_retry",
        },
      );
      expect(waiting.refused).toBe(true);
      expect(waiting.text).toContain("retry this same call");
      expect(waiting.reached).toEqual([]);
    }),
  );

  it.effect("full access runs it unasked, except the §7c set", () =>
    Effect.gen(function* () {
      const theme = yield* call(threadScope("thread-full"), "t3_theme_set");
      expect(theme).toMatchObject({ refused: false, asked: [], reached: [{ confirmed: false }] });
      const mcpServer = yield* call(threadScope("thread-full"), "t3_mcp_server_update");
      expect(mcpServer).toMatchObject({ refused: false, asked: ["t3_mcp_server_update"] });
    }),
  );

  it.effect("plan mode refuses forge writes before they run (dobig/fwai_code#693 item 8)", () =>
    Effect.gen(function* () {
      for (const name of ["pull_request_merge", "create_issue", "pull_request_create"]) {
        const refused = yield* call(threadScope("thread-plan"), name);
        expect(refused).toMatchObject({ refused: true, asked: [], reached: [] });
        expect(refused.text).toContain("leaves plan mode");
      }
      const read = yield* call(threadScope("thread-plan"), "list_issues");
      expect(read).toMatchObject({ refused: false, reached: [{ confirmed: undefined }] });
      const sensitive = yield* call(threadScope("thread-plan"), "fwai_credentials", {
        action: "read",
      });
      expect(sensitive.refused).toBe(true);
      expect(sensitive.text).not.toContain("leaves plan mode");
    }),
  );

  it.effect("auto runs thread and repository work, and asks for a merge", () =>
    Effect.gen(function* () {
      expect(yield* call(threadScope("thread-auto"), "t3_thread_send")).toMatchObject({
        refused: false,
        asked: [],
      });
      expect(yield* call(threadScope("thread-auto"), "pull_request_merge")).toMatchObject({
        refused: false,
        asked: ["pull_request_merge"],
      });
      // What full access confirms, auto confirms too.
      expect(
        yield* call(threadScope("thread-auto"), "t3_thread_configure", {
          toolSwitches: { browser: false },
        }),
      ).toMatchObject({ asked: ["t3_thread_configure"] });
    }),
  );

  it.effect("a delegated task confirms what the main run sends from the owner's account", () =>
    Effect.gen(function* () {
      const send = { action: "send" };
      expect(yield* call(threadScope("thread-full"), "fwai_chat_send", send)).toMatchObject({
        asked: [],
      });
      expect(
        yield* call(threadScope("thread-full", { subagent: true }), "fwai_chat_send", send),
      ).toMatchObject({ refused: false, asked: ["fwai_chat_send"] });
      expect(
        yield* call(threadScope("thread-full"), "fwai_chat_send", { action: "clear" }),
      ).toMatchObject({ asked: ["fwai_chat_send"] });
    }),
  );

  it.effect(
    "an unattended run fails what would need a card, and runs on the user's computer as its mode does",
    () =>
      Effect.gen(function* () {
        const write = yield* call(threadScope("thread-scheduled"), "t3_theme_set");
        expect(write).toMatchObject({ refused: true, asked: [], reached: [] });
        expect(write.text).toContain("scheduled task");
        const local = yield* call(threadScope("thread-scheduled-full"), FWAI_RUN_ON_LOCAL_TOOL);
        expect(local).toMatchObject({ refused: false, asked: [] });
        const asking = yield* call(threadScope("thread-scheduled"), FWAI_RUN_ON_LOCAL_TOOL);
        expect(asking).toMatchObject({ refused: true, asked: [], reached: [] });
        // What runs unasked still runs.
        expect(yield* call(threadScope("thread-scheduled-full"), "t3_theme_set")).toMatchObject({
          refused: false,
          asked: [],
        });
        // The stamp `/mcp` auth read: the thread is not read again.
        reads.length = 0;
        const stamped = threadScope("thread-not-read", {
          fwaiRun: {
            unattended: true,
            modes: { runtimeMode: "approval-required", interactionMode: "default" },
          },
        });
        expect(yield* call(stamped, "t3_theme_set")).toMatchObject({ refused: true, asked: [] });
        expect(reads).toEqual([]);
      }),
  );

  it.effect("a run whose modes fail to read runs nothing that asks or refuses in any mode", () =>
    Effect.gen(function* () {
      for (const name of [FWAI_RUN_ON_LOCAL_TOOL, "t3_theme_set", "create_issue"]) {
        expect(yield* call(threadScope("thread-gone"), name), name).toMatchObject({
          refused: true,
          text: CANNOT_ASK_TEXT,
          asked: [],
          reached: [],
        });
      }
    }),
  );

  it.effect(
    "a thread that is gone never acts on the user's computer, else its declaration decides",
    () =>
      Effect.gen(function* () {
        for (const threadId of ["thread-deleted", "thread-missing"]) {
          const local = yield* call(threadScope(threadId), FWAI_RUN_ON_LOCAL_TOOL);
          expect(local, threadId).toMatchObject({
            refused: true,
            text: CANNOT_ASK_TEXT,
            reached: [],
          });
          // The declaration refuses a thread that is gone.
          expect(yield* call(threadScope(threadId), "t3_theme_set"), threadId).toMatchObject({
            reached: [{ confirmed: undefined }],
          });
        }
      }),
  );

  it.effect("a collaborator's run is held to its own run's ceiling after its role check", () =>
    Effect.gen(function* () {
      const collaborator = threadScope("thread-full", {
        fwaiRun: { actingAccountId: "mallory", runtimeModeCeiling: "approval-required" },
      });
      expect(yield* call(collaborator, "t3_thread_send")).toMatchObject({
        refused: false,
        asked: ["t3_thread_send"],
      });
      expect(yield* call(collaborator, "t3_thread_read")).toMatchObject({
        refused: false,
        asked: [],
      });
    }),
  );

  it.effect("an external client's levels are the columns; it cannot be shown a card", () =>
    Effect.gen(function* () {
      const supervised = yield* call(clientScope("approval-required"), "create_issue");
      expect(supervised).toMatchObject({ refused: true, text: NO_CARD_TEXT, reached: [] });
      expect(yield* call(clientScope("auto"), "create_issue")).toMatchObject({ refused: false });
      expect(yield* call(clientScope("full-access"), "t3_theme_set")).toMatchObject({
        refused: false,
      });
      // Read-only: no sensitive reads; its writes reach their declaration, which refuses them.
      const credentials = yield* call(clientScope("read-only"), "fwai_credentials", {
        action: "read",
      });
      expect(credentials).toMatchObject({ refused: true, reached: [] });
      expect(credentials.text).toContain("read-only access");
      expect(yield* call(clientScope("read-only"), "t3_theme_set")).toMatchObject({
        reached: [{ confirmed: undefined }],
      });
    }),
  );

  it.effect("tools hidden from threads keep their visibility and still run as the mode says", () =>
    Effect.gen(function* () {
      const hidden = Context.make(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads);
      const stop = yield* call(
        clientScope("approval-required"),
        "t3_thread_force_stop",
        {},
        {
          annotations: hidden as Context.Context<never>,
        },
      );
      expect(stop).toMatchObject({ refused: true, text: NO_CARD_TEXT, reached: [] });
      const workflow = yield* call(
        clientScope("full-access"),
        "t3_workflow",
        { action: "start" },
        {
          annotations: hidden as Context.Context<never>,
        },
      );
      expect(workflow).toMatchObject({
        refused: false,
        asked: [],
        reached: [{ confirmed: false }],
      });
    }),
  );

  it.effect("a declaration's full-access check is skipped only after the owner's card", () =>
    Effect.gen(function* () {
      const caller = {
        scope: threadScope("thread-auto"),
        caller: undefined,
      } as unknown as Caller;
      const fullAccessCheck = Effect.fail(
        new OrchestratorMcpFailure({ code: "capability_denied", message: "needs full access" }),
      );
      const reached: Array<boolean> = [];
      const handle = () =>
        unlessModeCleared(caller)(fullAccessCheck).pipe(
          Effect.map(() => {
            reached.push(true);
            return ok;
          }),
          Effect.catch((failure) =>
            Effect.succeed(
              new McpSchema.CallToolResult({
                isError: true,
                content: [{ type: "text", text: failure.message }],
              }),
            ),
          ),
        );
      // Approved on its card: the mode is the card's.
      const confirmed = yield* call(
        threadScope("thread-supervised"),
        "t3_theme_set",
        {},
        {
          handle,
        },
      );
      expect(confirmed).toMatchObject({ refused: false, asked: ["t3_theme_set"] });
      // Let through unasked in auto: the declaration still demands full access.
      const unasked = yield* call(threadScope("thread-auto"), "t3_thread_send", {}, { handle });
      expect(unasked).toMatchObject({ refused: true, text: "needs full access", asked: [] });
      expect(reached).toEqual([true]);
    }),
  );

  it.effect("tool_call itself runs unasked; the tool it names runs through the gate", () =>
    Effect.gen(function* () {
      const scope = threadScope("thread-supervised");
      const forwarded = yield* call(scope, "tool_call", {
        name: "t3_theme_set",
        arguments: {},
      });
      expect(forwarded).toMatchObject({ refused: false, asked: [] });
      // `tool_call` calls the registered tool, which is wrapped like any other.
      const target = yield* call(scope, "t3_theme_set", {}, { outcome: "denied" });
      expect(target).toMatchObject({ refused: true, asked: ["t3_theme_set"] });
    }),
  );

  it.effect("a tool whose own card may ask a retry keeps the mode card's approval", () =>
    Effect.gen(function* () {
      const created = yield* call(threadScope("thread-supervised"), "pull_request_create");
      expect(created).toMatchObject({ asked: ["pull_request_create"], held: [true] });
      expect(created.released).toEqual(["pull_request_create"]);
      const issue = yield* call(threadScope("thread-supervised"), "create_issue");
      expect(issue).toMatchObject({ asked: ["create_issue"], held: [false], released: [] });
    }),
  );

  it.effect("the card names what the call needs, facts included", () =>
    Effect.gen(function* () {
      const connect = { action: "connect" };
      // Not connected: connecting approves the gateway's sign-in as the account (🔑).
      const signIn = yield* call(threadScope("thread-full"), "fwai_gateway", connect);
      expect(signIn.asked).toEqual(["fwai_gateway"]);
      expect(signIn.permissions[0]).toContain("account.gateway");
      const connected = yield* call(threadScope("thread-full"), "fwai_gateway", connect, {
        services: servicesWith({ gatewayAuth: gatewayAuth("connected") }),
      });
      expect(connected).toMatchObject({ refused: false, asked: [] });
    }),
  );

  it.effect("null for an optional argument is judged as the tool takes it: left out", () =>
    Effect.gen(function* () {
      const supervised = threadScope("thread-supervised");
      const asked = (name: string, args: Record<string, unknown>) =>
        Effect.map(call(supervised, name, args), (result) => result.asked);
      // Not a call the table cannot place, which no mode would judge.
      expect(yield* asked("schedule_task", { action: null, prompt: "x" })).toEqual([
        "schedule_task",
      ]);
      expect(yield* asked("fwai_client_preferences_update", { target: null })).toEqual([
        "fwai_client_preferences_update",
      ]);
      expect(yield* asked("request_secret", { name: "github", value: null })).toEqual([
        "request_secret",
      ]);
      expect(yield* asked("request_secret", { label: "x", name: null, value: null })).toEqual([]);
      expect(yield* asked("t3_thread_configure", { runtimeMode: null })).toEqual([]);
      expect(yield* asked("t3_thread_configure", { gatewayProjectId: null })).toEqual([
        "t3_thread_configure",
      ]);
      const colleague = { to: "bob", body: "x" };
      const card = yield* asked("fwai_agent_request", colleague);
      expect(yield* asked("fwai_agent_request", { ...colleague, cancelRequestId: null })).toEqual(
        card,
      );
    }),
  );

  it.effect("request_secret's own prompt is its confirmation; naming an entry asks a card", () =>
    Effect.gen(function* () {
      expect(
        yield* call(threadScope("thread-supervised"), "request_secret", { label: "Token" }),
      ).toMatchObject({ refused: false, asked: [] });
      expect(
        yield* call(threadScope("thread-supervised"), "request_secret", { name: "github" }),
      ).toMatchObject({ asked: ["request_secret"] });
      expect(
        yield* call(threadScope("thread-plan"), "request_secret", { label: "Token" }),
      ).toMatchObject({ refused: true, reached: [] });
      expect(
        yield* call(threadScope("thread-scheduled"), "request_secret", { label: "Token" }),
      ).toMatchObject({ refused: true, reached: [] });
    }),
  );

  it.effect("only the owner's own run in Auto uses a vault entry without a card", () =>
    Effect.gen(function* () {
      const entry = { name: "github" };
      const auto = { runtimeMode: "auto", interactionMode: "default" } as const;
      const asks = (scope: McpInvocationContext.McpInvocationScope) =>
        call(scope, "request_secret", entry).pipe(Effect.map(({ asked }) => asked.length > 0));
      expect(yield* asks(threadScope("thread-auto"))).toBe(false);
      expect(yield* asks(threadScope("thread-auto", { subagent: true }))).toBe(false);
      expect(yield* asks(threadScope("thread-auto", { fwaiRun: { modes: auto } }))).toBe(false);
      expect(yield* asks(threadScope("thread-supervised"))).toBe(true);
      // A linked environment's thread, as auth read it and as the projection says.
      expect(
        yield* asks(threadScope("thread-auto", { fwaiRun: { modes: auto, fencedLink: true } })),
      ).toBe(true);
      expect(yield* asks(threadScope("thread-auto-linked"))).toBe(true);
      const colleague = yield* call(
        threadScope("thread-auto", { fwaiRun: { modes: auto, actingAccountId: "user-bob" } }),
        "request_secret",
        entry,
      );
      expect(colleague.reached.some(({ confirmed }) => confirmed === false)).toBe(false);
      const client = yield* call(clientScope("auto"), "request_secret", entry);
      expect(client).toMatchObject({ refused: true, reached: [] });
    }),
  );

  it.effect("a null optional action or target asks the card an omitted one does (#946)", () =>
    Effect.gen(function* () {
      const calls: ReadonlyArray<readonly [string, string, Record<string, unknown>]> = [
        ["t3_project_clone", "action", { url: "https://example.com/r.git" }],
        ["pull_request_update", "action", { title: "x" }],
        ["schedule_task", "action", { prompt: "x", schedule: { kind: "once" } }],
        ["fwai_client_preferences_update", "target", { preferences: {} }],
      ];
      const seen = [];
      for (const [name, argument, args] of calls) {
        const omitted = yield* call(threadScope("thread-supervised"), name, args);
        const nulled = yield* call(threadScope("thread-supervised"), name, {
          ...args,
          [argument]: null,
        });
        seen.push({ name, omitted: omitted.asked, nulled: nulled.asked, ran: nulled.reached });
      }
      expect(seen).toEqual(
        calls.map(([name]) => ({
          name,
          omitted: [name],
          nulled: [name],
          ran: [{ confirmed: true }],
        })),
      );

      // t3_thread_configure's null clears these settings: a write, asked as one.
      const supervised = threadScope("thread-supervised");
      for (const cleared of ["gatewayProjectId", "limitRecovery"]) {
        expect(
          yield* call(supervised, "t3_thread_configure", { [cleared]: null }),
          cleared,
        ).toMatchObject({ asked: ["t3_thread_configure"], reached: [{ confirmed: true }] });
      }
      // A null run mode changes nothing: a read, which the gate never judges.
      expect(yield* call(supervised, "t3_thread_configure", { runtimeMode: null })).toMatchObject({
        refused: false,
        asked: [],
        reached: [{ confirmed: undefined }],
      });
    }),
  );

  it.effect("without the confirm card service a card's call is refused; tests opt out", () =>
    Effect.gen(function* () {
      const refused = yield* call(
        threadScope("thread-supervised"),
        "t3_theme_set",
        {},
        {
          noCards: true,
        },
      );
      expect(refused).toMatchObject({ refused: true, text: CANNOT_ASK_TEXT, reached: [] });
      const optedOut = yield* call(
        threadScope("thread-supervised"),
        "t3_theme_set",
        {},
        {
          noCards: true,
          withoutCardsForTests: true,
        },
      );
      expect(optedOut).toMatchObject({ refused: false, reached: [{ confirmed: undefined }] });
      // A refusal never needs a card.
      const plan = yield* call(
        threadScope("thread-plan"),
        "t3_theme_set",
        {},
        {
          noCards: true,
          withoutCardsForTests: true,
        },
      );
      expect(plan).toMatchObject({ refused: true, reached: [] });
    }),
  );
});
