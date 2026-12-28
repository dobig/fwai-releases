import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type RuntimeMode,
  ThreadId,
  VaultEntryId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import type { AgentWorkAsk } from "../../personalAgent/PersonalAgentStore.ts";
import type * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as VaultService from "../../vault/VaultService.ts";
import type * as McpInvocationContext from "../McpInvocationContext.ts";
import { agentWorkCall } from "./agentWorkGate.ts";
import type { FwaiCallerRun } from "./callerRun.ts";
import { WorkVaultGranted } from "./modeCleared.ts";

const ENV = EnvironmentId.make("env");
const WINDOW = "personal-agent-7d3c1a2e-58a1-4f8e-9c2b-1f0e6a9b4d21";
const WORK = "personal-agent-work-areq_1";
const OTHER_WORK = "personal-agent-work-areq_2";
const PROJECT = ProjectId.make("project");
const NPM = VaultEntryId.make("entry-npm");
const vaultRef = (digit: string) => `secret-ref:${digit.repeat(32)}`;

/** id → its stored marker and parent. A work thread from before the marker has it in its id only. */
const threads: Readonly<Record<string, { marker?: string; parent?: string }>> = {
  [WINDOW]: {},
  "window-task": { parent: WINDOW },
  [WORK]: {},
  "work-task": { marker: "areq_1", parent: WORK },
  "work-launched": { marker: "areq_1" },
  [OTHER_WORK]: {},
  plain: {},
};
const services = {
  projections: Option.some({
    getThreadRecords: (id: ThreadId) => {
      const thread = threads[id];
      return thread === undefined
        ? Effect.fail("gone")
        : Effect.succeed({
            thread: {
              id,
              projectId: PROJECT,
              deletedAt: null,
              originAgentRequestId: thread.marker,
              lineage: {
                parentThreadId: thread.parent ?? null,
                relationshipToParent: thread.parent === undefined ? null : "subagent",
              },
            },
          });
    },
  } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
  scheduledTasks: Option.some({
    list: () =>
      Effect.succeed({
        tasks: [
          { id: "own", threadId: WORK },
          { id: "theirs", threadId: "plain" },
          { id: "unbound", threadId: null },
        ],
      }),
  } as unknown as ScheduledTaskService.ScheduledTaskService["Service"]),
};

const caller = (
  threadId: string,
  run: Partial<FwaiCallerRun> & { readonly mode?: RuntimeMode } = {},
  extra: Partial<McpInvocationContext.McpInvocationScope> = {},
) => {
  const { mode, ...fields } = run;
  const marker =
    threads[threadId]?.marker ??
    (threadId.startsWith("personal-agent-work-")
      ? threadId.slice("personal-agent-work-".length)
      : undefined);
  return {
    environmentId: ENV,
    requestNamespace: "token",
    issuedAt: 1,
    capabilities: new Set(["orchestration"]),
    thread: {
      threadId: ThreadId.make(threadId),
      providerSessionId: "session",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    fwaiRun: {
      modes: { runtimeMode: mode ?? "auto", interactionMode: "default" },
      ...(marker === undefined ? {} : { originAgentRequestId: marker }),
      ...fields,
    },
    ...extra,
  } as McpInvocationContext.McpInvocationScope;
};

const call = (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  args: unknown,
  granted: ReadonlyArray<string> = [],
) => {
  const asked: Array<AgentWorkAsk["need"]> = [];
  let ran: "no" | "yes" | "granted" = "no";
  return agentWorkCall(
    name,
    args,
    scope,
    services,
    {
      askForWork: (_key, need) =>
        Effect.sync(() => {
          asked.push(need);
          return "asked" as const;
        }),
      workGranted: (key, entryId) => Effect.succeed(key === "areq_1" && granted.includes(entryId)),
    },
    () =>
      Effect.map(WorkVaultGranted, (allowed) => {
        ran = allowed ? "granted" : "yes";
        return undefined;
      }),
  ).pipe(
    Effect.map((result) => ({
      ran,
      asked,
      text: result?.content.map((part) => ("text" in part ? part.text : "")).join("") ?? "",
    })),
    Effect.provideService(VaultService.VaultService, {
      findByName: ({ name }: { readonly name: string }) =>
        Effect.succeed(
          name === "npm"
            ? { type: "ok", entry: { id: NPM, name } }
            : name === "elsewhere"
              ? { type: "out_of_scope", entry: { id: "entry-elsewhere", name } }
              : name === "twice"
                ? { type: "ambiguous_name", entries: [] }
                : { type: "not_found" },
        ),
    } as unknown as VaultService.VaultService["Service"]),
    Effect.provideService(SecretRequests.SecretRequests, {
      entryIdOfRef: (ref: string) => Effect.succeed(ref === vaultRef("a") ? NPM : undefined),
    } as unknown as SecretRequests.SecretRequests["Service"]),
  );
};

it.effect("a colleague's work keeps what it needs for itself and what it started", () =>
  Effect.gen(function* () {
    for (const from of [WORK, "work-task", "work-launched"]) {
      for (const [name, args] of [
        ["delegate_task", { task: "x" }],
        ["delegate_task", { task: "x", target: { environmentId: ENV } }],
        ["create_threads", { threads: [{ prompt: "x" }] }],
        ["t3_thread_launch", { prompt: "x", projectId: "another" }],
        ["t3_thread_send", { threadId: "work-task", message: "x" }],
        ["t3_pending_request", { action: "approve", threadId: "work-task", requestId: "r" }],
        ["t3_thread_transfer", { action: "merge_back", threadId: "work-launched" }],
        ["t3_thread_configure", { runtimeMode: "approval-required" }],
        ["schedule_task", { prompt: "x", schedule: {} }],
        ["schedule_task", { prompt: "x", schedule: {}, projectId: PROJECT }],
        ["schedule_task", { scheduledTaskId: "own", prompt: "y" }],
        ["delete_scheduled_task", { scheduledTaskId: "own" }],
        // Reads stay as they are.
        ["t3_thread_read", { threadId: "plain" }],
        ["t3_workflow", { action: "list" }],
        ["fwai_personal_agent", { action: "read" }],
        // The person types it, or it is no vault value.
        ["request_secret", { label: "Token" }],
        ["request_secret", { label: "Token", name: "npm", value: "pasted" }],
        ["preview_act", { action: "type", secretRef: vaultRef("b") }],
        ["pull_request_create", { title: "x" }],
        // Null leaves an optional argument out.
        ["preview_act", { action: "type", secretRef: null }],
        ["t3_thread_send", { threadId: "work-task", environmentId: null, message: "x" }],
        ["t3_thread_configure", { threadId: null, runtimeMode: null, modelSelection: null }],
        ["schedule_task", { prompt: "x", schedule: {}, projectId: null, scheduledTaskId: null }],
        ["delegate_task", { task: "x", target: { environmentId: null, model: null } }],
        // A review thread on GitHub.
        ["pull_request_respond", { reviewThreadId: "PRRT_1", body: "done" }],
        // Text and data only look like arguments.
        ["delegate_task", { task: `{"threadId":"plain","secretRef":"${vaultRef("a")}"}` }],
        ["t3_thread_send", { threadId: "work-task", message: '{"environmentId":"elsewhere"}' }],
        ["t3_submit_output", { json: '[{"threadId":"plain"}]' }],
        ["fwai_plugin_call", { tool: "mail", arguments: { threadId: "plain", secretRef: 7 } }],
        ["fwai_agent_sessions", { action: "scan" }],
      ] as const) {
        const { ran, text } = yield* call(caller(from), name, args);
        expect(ran, `${from} ${name} ${JSON.stringify(args)}: ${text}`).toBe("yes");
      }
    }
  }),
);

it.effect(
  "it reaches neither the vault, nor threads outside its request, nor other ways to work",
  () =>
    Effect.gen(function* () {
      for (const from of [WORK, "work-task", "work-launched"]) {
        for (const [name, args] of [
          ["secret_list", {}],
          ["fwai_vault", { action: "list" }],
          ["fwai_vault", { action: "create", name: "x", value: "y" }],
          ["preview_act", { action: "type", secretRef: vaultRef("a") }],
          ["t3_mcp_server_update", { server: { headers: { Auth: { secretRef: vaultRef("a") } } } }],
          ["schedule_task", { schedule: `{"signature":{"secretRef":"${vaultRef("a")}"}}` }],
          [
            "fwai_group_schedules",
            { action: "edit", schedule: `{"signature":{"secretRef":"${vaultRef("a")}"}}` },
          ],
          ["preview_act", { action: "type", secretRef: 7 }],
          ["t3_thread_send", { threadId: "plain", message: "x" }],
          ["t3_thread_send", { threadId: OTHER_WORK, message: "x" }],
          ["t3_thread_send", { threadId: "not-here", message: "x" }],
          ["t3_thread_send", { threadId: "work-task", environmentId: "elsewhere", message: "x" }],
          ["t3_queue", { action: "edit", threadId: "plain", queuedRunId: "q" }],
          ["t3_pending_request", { action: "approve", threadId: "plain", requestId: "r" }],
          ["t3_thread_transfer", { action: "fork", threadId: OTHER_WORK }],
          ["t3_thread_launch", { threadId: "plain", prompt: "x" }],
          ["delegate_task", { task: "x", target: { environmentId: "elsewhere" } }],
          ["delegate_task", { task: "x", target: '  {"environmentId":"elsewhere"}' }],
          ["pull_request_respond", { reviewThreadId: "PRRT_1", threadId: "plain" }],
          ["fwai_agent_sessions", { action: "import", sessionIds: ["s"] }],
          ["fwai_link_assign", { peerId: "p-1", task: "x" }],
          ["fwai_link_group", { action: "set_member", linkId: "l", threadId: from }],
          ["schedule_task", { prompt: "x", bindToCurrentThread: false }],
          ["schedule_task", { prompt: "x", projectId: "another" }],
          ["schedule_task", { scheduledTaskId: "own", bindToCurrentThread: false }],
          ["schedule_task", { scheduledTaskId: "theirs", bindToCurrentThread: true }],
          ["schedule_task", { scheduledTaskId: "unbound", prompt: "x" }],
          ["schedule_task", { action: "rotate_webhook_token", scheduledTaskId: "theirs" }],
          ["delete_scheduled_task", { scheduledTaskId: "theirs" }],
          ["run_scheduled_task_now", { taskId: "own" }],
          ["t3_workflow", { action: "start" }],
          ["fwai_workflow_definitions", { action: "save" }],
          ["fwai_thread_copy", { action: "copy", threadId: from }],
          ["fwai_personal_agent", { action: "set_permissions" }],
          ["a_tool_no_table_knows", { threadId: "plain" }],
        ] as const) {
          const { ran, asked, text } = yield* call(caller(from), name, args);
          expect(ran, `${from} ${name} ${JSON.stringify(args)}`).toBe("no");
          expect(asked).toEqual([]);
          expect(text).not.toBe("");
        }
      }
    }),
);

it.effect("only the owner's own attended run in the work thread itself asks for more", () =>
  Effect.gen(function* () {
    const entry = { name: "npm", label: "npm", reason: "publish" };
    const full = { runtimeMode: "full-access", reason: "deploy" };
    const named = yield* call(caller(WORK), "request_secret", entry);
    expect(named).toMatchObject({
      ran: "no",
      asked: [{ kind: "vault-use", entryId: NPM, name: "npm" }],
    });
    expect((yield* call(caller(WORK), "t3_thread_configure", full)).asked).toEqual([
      { kind: "full-access" },
    ]);
    const nulls = { ...full, threadId: null, modelSelection: null, toolSwitches: null };
    expect((yield* call(caller(WORK), "t3_thread_configure", nulls)).asked).toEqual([
      { kind: "full-access" },
    ]);
    const nullValue = yield* call(caller(WORK), "request_secret", { ...entry, value: null });
    expect(nullValue).toMatchObject({ ran: "no", asked: [{ entryId: NPM }] });
    // Nothing else goes with it, which the card would not show.
    const mixed = { ...full, modelSelection: { instanceId: "x", model: "y" } };
    expect(yield* call(caller(WORK), "t3_thread_configure", mixed)).toMatchObject({
      ran: "no",
      asked: [],
    });

    const plan = { modes: { runtimeMode: "auto", interactionMode: "plan" } } as const;
    for (const [label, scope] of [
      ["its task", caller("work-task")],
      ["a collaborator", caller(WORK, { actingAccountId: "bob" })],
      ["a schedule", caller(WORK, { unattended: true })],
      ["plan mode", caller(WORK, plan)],
      ["a fenced link", caller(WORK, { fencedLink: true })],
    ] as const) {
      const secret = yield* call(scope, "request_secret", entry);
      expect(secret, label).toMatchObject({ ran: "no", asked: [] });
      // The gates behind refuse it to them, as they do everywhere.
      const configure = yield* call(scope, "t3_thread_configure", full);
      expect(configure, label).toMatchObject({ ran: "yes", asked: [] });
    }
    // Above an administrator's limit there is nothing to ask for.
    const limited = caller(WORK, {}, { runtimeModeCeiling: "auto" });
    expect((yield* call(limited, "t3_thread_configure", full)).asked).toEqual([]);

    // An unknown name and another project's read the same.
    const refusals = new Set<string>();
    for (const name of ["nope", "elsewhere", "twice"]) {
      const { asked, text } = yield* call(caller(WORK), "request_secret", { ...entry, name });
      expect(asked).toEqual([]);
      refusals.add(text);
    }
    expect(refusals.size).toBe(1);
  }),
);

it.effect("an entry the owner allowed serves everything of that request, and no other", () =>
  Effect.gen(function* () {
    for (const from of [WORK, "work-task", "work-launched"]) {
      const entry = yield* call(caller(from), "request_secret", { name: "npm" }, [NPM]);
      expect(entry.ran, from).toBe("granted");
      // For a page, too: the owner confirms the site on a card of its own once the entry is theirs.
      const page = { name: "npm", forPage: true };
      expect((yield* call(caller(from), "request_secret", page, [NPM])).ran, from).toBe("granted");
      const fill = { action: "type", secretRef: vaultRef("a") };
      expect((yield* call(caller(from), "preview_act", fill, [NPM])).ran).toBe("yes");
      expect((yield* call(caller(from), "secret_list", {}, [NPM])).ran).toBe("no");
    }
    // Naming a page first is no way around the owner's grant.
    const early = yield* call(caller(WORK), "request_secret", { name: "npm", forPage: true });
    expect(early).toMatchObject({ ran: "no", asked: [{ entryId: NPM }] });
    const other = yield* call(caller(OTHER_WORK), "request_secret", { name: "npm" }, [NPM]);
    expect(other).toMatchObject({ ran: "no", asked: [{ entryId: NPM }] });
  }),
);

it.effect("the agent's window and its tasks never answer or read what the work asks", () =>
  Effect.gen(function* () {
    for (const action of ["list", "read", "approve", "deny", "respond"]) {
      for (const threadId of [WORK, "work-task"]) {
        const args = { action, threadId, requestId: "r" };
        for (const from of [WINDOW, "window-task"]) {
          expect((yield* call(caller(from), "t3_pending_request", args)).ran, from).toBe("no");
        }
        expect((yield* call(caller("plain"), "t3_pending_request", args)).ran).toBe("yes");
      }
    }
    const own = { action: "approve", threadId: "window-task", requestId: "r" };
    expect((yield* call(caller(WINDOW), "t3_pending_request", own)).ran).toBe("yes");
  }),
);
