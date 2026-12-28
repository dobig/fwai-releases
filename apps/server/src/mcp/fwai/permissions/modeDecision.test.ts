import { describe, expect, it } from "@effect/vitest";
import {
  FWAI_PERMISSIONS,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts";
import { FWAI_RUN_ON_LOCAL_TOOL } from "@t3tools/shared/fwaiMcpNames";

import {
  type ModeCall,
  type ModeDecision,
  type ModeRow,
  MODE_ROWS,
  RUNTIME_MODE_ORDER,
  modeCall,
  modeDecision,
} from "./modeDecision.ts";
import { botNeverPermission } from "./botNever.ts";
import {
  TOOL_PERMISSIONS,
  legacyTools,
  type ToolArgumentRule,
  type ToolCondition,
  type ToolPermissionRule,
  resolveToolCall,
} from "./toolPermissions.ts";
import { selfProtection } from "./selfProtection.ts";

type Cell = "✅" | "🟨" | "❌";

/** The §7d columns: plan, then supervised, auto-accept-edits, auto and full access. */
const COLUMNS: ReadonlyArray<{
  readonly interactionMode: ProviderInteractionMode;
  readonly runtimeMode: RuntimeMode;
}> = [
  { interactionMode: "plan", runtimeMode: "full-access" },
  { interactionMode: "default", runtimeMode: "approval-required" },
  { interactionMode: "default", runtimeMode: "auto-accept-edits" },
  { interactionMode: "default", runtimeMode: "auto" },
  { interactionMode: "default", runtimeMode: "full-access" },
];

/** The gate's ⏻ fact for a run in a cloud environment on provider `codex`. */
const SELF = {
  providerInstanceId: "codex",
  environmentId: "environment-1",
  cloudEnvironment: true,
};

const callOf = (name: string, args: Record<string, unknown> = {}): ModeCall => {
  const guarded = selfProtection(name, args, SELF);
  const call = modeCall(
    name,
    args,
    guarded?.kind === "confirm" ? new Set<ToolCondition>(["call.cutsOffCaller"]) : undefined,
  );
  if (call === undefined) throw new Error(`${name} is not covered`);
  return call;
};

const cell = (
  call: ModeCall,
  column: (typeof COLUMNS)[number],
  run: { readonly subagent?: boolean; readonly unattended?: boolean } = {},
): Cell => {
  const decision = modeDecision({
    ...column,
    subagent: run.subagent === true,
    unattended: run.unattended === true,
    call,
  });
  return decision.kind === "allow" ? "✅" : decision.kind === "confirm" ? "🟨" : "❌";
};

const row = (call: ModeCall, run?: Parameters<typeof cell>[2]) =>
  COLUMNS.map((column) => cell(call, column, run));

/** Each row of the matrix with its tools, as the permissions design §7d draws it. */
const MATRIX: ReadonlyArray<{
  readonly name: string;
  readonly row: ModeRow;
  readonly calls: ReadonlyArray<readonly [string, Record<string, unknown>?]>;
  readonly main: ReadonlyArray<Cell>;
  /** A delegated task, where the matrix draws it apart. */
  readonly subagent?: ReadonlyArray<Cell>;
}> = [
  {
    name: "普通读",
    row: "read",
    calls: [
      ["t3_thread_read"],
      ["preview_snapshot"],
      ["device_list"],
      ["fwai_desktop", { action: "read" }],
      ["fwai_plugins", { action: "guide" }],
      ["fwai_plugins", { action: "list" }],
      ["fwai_plugins", { action: "get" }],
      ["fwai_plugin_query", { plugin: "todo", tool: "list" }],
    ],
    main: ["✅", "✅", "✅", "✅", "✅"],
  },
  {
    name: "敏感读",
    row: "sensitiveRead",
    calls: [
      ["fwai_credentials", { action: "read" }],
      ["fwai_vault", { action: "list" }],
      ["fwai_plugins", { action: "kv_list" }],
      ["fwai_plugins", { action: "kv_get" }],
    ],
    main: ["❌", "🟨", "🟨", "✅", "✅"],
  },
  {
    name: "纯输出",
    row: "output",
    calls: [["send_to_user"], ["t3_submit_output"], ["html_preview"], ["html_render"]],
    main: ["✅", "✅", "✅", "✅", "✅"],
  },
  {
    name: "子任务",
    row: "subagents",
    calls: [["delegate_task"], ["task_status"], ["task_cancel"]],
    main: ["✅", "✅", "✅", "✅", "✅"],
  },
  {
    name: "浏览器和设备的操作",
    row: "browserDevice",
    calls: [
      ["preview_open"],
      ["preview_evaluate"],
      ["preview_act", { action: "upload" }],
      ["device_open"],
    ],
    main: ["❌", "🟨", "🟨", "✅", "✅"],
  },
  {
    name: "线程写、开新线程",
    row: "threadWrite",
    calls: [
      ["t3_thread_send"],
      ["t3_thread_launch"],
      ["create_threads"],
      ["t3_queue", { action: "edit" }],
      ["t3_attachment_prepare_upload"],
      ["t3_attachment_discard"],
      ["t3_thread_send_attachments"],
      ["t3_worktree_handoff"],
      ["t3_thread_force_stop"],
    ],
    main: ["❌", "🟨", "🟨", "✅", "✅"],
  },
  {
    name: "Forge 写",
    row: "forgeWrite",
    calls: [["pull_request_create"], ["create_issue"], ["ci_rerun"]],
    main: ["❌", "🟨", "🟨", "✅", "✅"],
  },
  {
    name: "pull_request_merge",
    row: "forgeMerge",
    calls: [["pull_request_merge"]],
    main: ["❌", "🟨", "🟨", "🟨", "✅"],
  },
  {
    name: "环境写",
    row: "environmentWrite",
    calls: [
      ["t3_theme_set"],
      ["t3_environment_preferences_update"],
      ["fwai_usage", { action: "refresh_rates" }],
      ["schedule_task", { name: "daily" }],
      ["schedule_task", { name: "daily", secretRef: { name: "token" } }],
      ["fwai_provider_feedback"],
      ["t3_worktree_status", { action: "add_repository" }],
      ["request_secret"],
      ["request_secret", { name: "github", value: "pasted" }],
      // Running and controlling workflows is an environment write; only defining them is not.
      ["t3_workflow", { action: "start" }],
      ["t3_workflow", { action: "signal" }],
      ["t3_workflow", { action: "store_set" }],
      // An agent's own plugins: a revision waiting for approval, turning one off, removing it.
      ["fwai_plugins", { action: "create_or_update" }],
      ["fwai_plugins", { action: "set_enabled" }],
      ["fwai_plugins", { action: "remove" }],
    ],
    main: ["❌", "🟨", "🟨", "🟨", "✅"],
  },
  {
    name: "使用保险箱条目",
    row: "secretUse",
    calls: [["request_secret", { name: "github" }]],
    main: ["❌", "🟨", "🟨", "🟨", "✅"],
  },
  {
    name: "插件数据写",
    row: "pluginDataWrite",
    calls: [
      ["fwai_plugins", { action: "kv_set" }],
      ["fwai_plugins", { action: "kv_delete" }],
    ],
    main: ["❌", "🟨", "🟨", "✅", "✅"],
  },
  {
    name: "插件 tool 调用",
    row: "pluginToolCall",
    calls: [["fwai_plugin_call", { plugin: "todo", tool: "add" }]],
    main: ["❌", "✅", "✅", "✅", "✅"],
  },
  {
    name: "环境写：第 7c 节子集（⚙、对外暴露、不可撤销、⏻）",
    row: "environmentWrite",
    calls: [
      ["t3_mcp_server_update"],
      ["fwai_project_publish"],
      ["fwai_usage", { action: "consume_reset_credit" }],
      ["fwai_server_update", { action: "update" }],
      ["fwai_desktop", { action: "set_exposure" }],
      // A tool switch is a security setting: never unasked, also not in auto.
      ["t3_thread_configure", { toolSwitches: { browser: false } }],
    ],
    main: ["❌", "🟨", "🟨", "🟨", "🟨"],
  },
  {
    name: "工作流定义（writesOwnerWork）",
    row: "ownerWork",
    calls: [
      ["fwai_workflow_definitions", { action: "save" }],
      ["fwai_workflow_definitions", { action: "delete" }],
    ],
    main: ["❌", "❌", "❌", "❌", "🟨"],
  },
  {
    name: "account.chat.send",
    row: "chatSend",
    calls: [["fwai_chat_send", { action: "send" }]],
    main: ["❌", "🟨", "🟨", "🟨", "✅"],
    subagent: ["❌", "🟨", "🟨", "🟨", "🟨"],
  },
  {
    name: "account.chat.clear、account.chat.social",
    row: "chatClearSocial",
    calls: [
      ["fwai_chat_send", { action: "clear" }],
      ["fwai_chat_group", { action: "create" }],
      ["fwai_chat_contacts", { action: "withdraw" }],
    ],
    main: ["❌", "🟨", "🟨", "🟨", "🟨"],
    subagent: ["❌", "🟨", "🟨", "🟨", "🟨"],
  },
  {
    name: "其他 account.* / client.* 写",
    row: "accountWrite",
    calls: [
      ["fwai_client_preferences_update"],
      ["fwai_desktop_browser", { action: "clear_cache" }],
      ["fwai_agent_request", { cancelRequestId: "request-1" }],
      // ⏻ that cuts nothing off the caller: turning Connect on, the cloud on, another environment.
      ["fwai_connect", { action: "enable" }],
      ["fwai_cloud_environment", { action: "turn_on" }],
      ["fwai_account_environments", { action: "unlink", environmentId: "environment-2" }],
    ],
    main: ["❌", "🟨", "🟨", "🟨", "✅"],
    subagent: ["❌", "🟨", "🟨", "🟨", "🟨"],
  },
  {
    name: "其他 account.* / client.* 写：第 7c 节子集",
    row: "accountWrite",
    calls: [
      ["fwai_cloud_environment", { action: "turn_off" }],
      ["fwai_connect", { action: "disconnect" }],
      ["fwai_account_environments", { action: "unlink" }],
      ["fwai_desktop_app", { action: "update_install" }],
    ],
    main: ["❌", "🟨", "🟨", "🟨", "🟨"],
    subagent: ["❌", "🟨", "🟨", "🟨", "🟨"],
  },
  {
    name: "🔑 代人审批",
    row: "approveForOthers",
    calls: [
      ["t3_pending_request", { action: "approve" }],
      ["fwai_vault", { action: "answer_approval" }],
      ["fwai_group_ai", { action: "approve" }],
      // A decision field turns down only on the two tools whose answer it is.
      ["fwai_group_ai", { action: "approve", decision: "deny" }],
      ["fwai_vault", { action: "answer_approval", decision: "reject" }],
      ["fwai_personal_agent", { action: "decide_request", decision: "deny" }],
    ],
    main: ["❌", "🟨", "🟨", "🟨", "🟨"],
  },
  {
    name: "🔑 签发凭证（配对、邀请、访客链接，webhook 地址）",
    row: "issueIdentity",
    calls: [
      ["fwai_thread_shares", { action: "create_guest_link" }],
      ["fwai_thread_shares", { action: "create_invite_link" }],
      ["fwai_connect", { action: "create_pairing_link" }],
      ["schedule_task", { action: "rotate_webhook_token", scheduledTaskId: "task-1" }],
    ],
    main: ["❌", "🟨", "🟨", "🟨", "🟨"],
  },
  {
    name: "🔑 权限的非审批写（按自己的行）",
    row: "accountWrite",
    calls: [
      ["fwai_personal_agent", { action: "block" }],
      ["fwai_personal_agent", { action: "unblock" }],
      ["fwai_group_schedules", { action: "set_enabled" }],
      ["fwai_group_schedules", { action: "delete" }],
    ],
    main: ["❌", "🟨", "🟨", "🟨", "✅"],
    subagent: ["❌", "🟨", "🟨", "🟨", "🟨"],
  },
  {
    name: "run_on_local",
    row: "runOnLocal",
    calls: [[FWAI_RUN_ON_LOCAL_TOOL]],
    main: ["❌", "🟨", "🟨", "🟨", "✅"],
    subagent: ["❌", "🟨", "🟨", "🟨", "✅"],
  },
];

const CALLS = MATRIX.flatMap((entry) =>
  entry.calls.map(([name, args]) => ({ entry, name, args: args ?? {} })),
);

describe("modeDecision (the permissions design §7d)", () => {
  it.each(CALLS)("$entry.name: $name $args", ({ entry, name, args }) => {
    const call = callOf(name, args);
    expect(call.row).toBe(entry.row);
    expect(row(call)).toEqual(entry.main);
    expect(row(call, { subagent: true })).toEqual(entry.subagent ?? entry.main);
  });

  it("the owner's own run in Auto uses a vault entry unasked, and nothing else changes", () => {
    const decide = (name: string, args: Record<string, unknown>) =>
      COLUMNS.map(
        (column) =>
          modeDecision({
            ...column,
            subagent: false,
            unattended: false,
            ownerOwnRun: true,
            call: callOf(name, args),
          }).kind,
      );
    expect(decide("request_secret", { name: "github" })).toEqual([
      "refuse",
      "confirm",
      "confirm",
      "allow",
      "allow",
    ]);
    expect(decide("request_secret", { name: "github", value: "pasted" })[3]).toBe("confirm");
    expect(decide("fwai_vault", { action: "create" })[3]).toBe("confirm");
  });

  it("a delegated task's every call on the account or the client is confirmed, reads too (§6a item 11)", () => {
    const read = callOf("fwai_client_preferences_read");
    expect(row(read)).toEqual(["✅", "✅", "✅", "✅", "✅"]);
    // Plan mode never runs more than another mode: there it is refused.
    expect(row(read, { subagent: true })).toEqual(["❌", "🟨", "🟨", "🟨", "🟨"]);
  });

  it("taking back or turning down needs no 🔑 or ⏻ card", () => {
    expect(row(callOf("fwai_local_device", { action: "deny" }))).toEqual([
      "❌",
      "🟨",
      "🟨",
      "🟨",
      "✅",
    ]);
    expect(row(callOf("fwai_provider_install", { action: "cancel" }))[4]).toBe("✅");
    // ⏻ only on what the caller runs on (the gate refuses its own provider before this).
    expect(row(callOf("fwai_provider_install", { action: "uninstall" }))[4]).toBe("✅");
    expect(row(callOf("fwai_vault", { action: "answer_approval", decision: "deny" }))[4]).toBe(
      "✅",
    );
    expect(row(callOf("fwai_vault", { action: "answer_approval", decision: "allow" }))[4]).toBe(
      "🟨",
    );
  });

  it("workflow definitions need the broadest mode an administrator allows, then a card", () => {
    const call = callOf("fwai_workflow_definitions", { action: "save" });
    const decide = (runtimeMode: RuntimeMode) =>
      modeDecision({
        interactionMode: "default",
        runtimeMode,
        broadestRuntimeMode: "auto",
        unattended: false,
        subagent: false,
        call,
      }).kind;
    expect(decide("auto")).toBe("confirm");
    expect(decide("auto-accept-edits")).toBe("refuse");
  });

  describe("unattended runs (§6a item 8)", () => {
    it.each(MATRIX)("$name: every 🟨 becomes ❌", (entry) => {
      const [name, args] = entry.calls[0]!;
      const call = callOf(name, args);
      const expected = entry.main.map((cell): Cell => (cell === "🟨" ? "❌" : cell));
      expect(row(call, { unattended: true })).toEqual(expected);
    });

    it("a desktop host write runs as the thread's mode would run it", () => {
      const hostWrite: ModeCall = {
        row: "environmentWrite",
        permissions: [],
        confirmsUnderFullAccess: false,
        hostWrite: true,
        accountOrClient: false,
      };
      expect(row(hostWrite, { unattended: true })).toEqual(
        row(hostWrite).map((cell): Cell => (cell === "🟨" ? "❌" : cell)),
      );
    });

    it("a desktop host read still runs", () => {
      expect(row(callOf("fwai_desktop", { action: "network" }), { unattended: true })).toEqual([
        "✅",
        "✅",
        "✅",
        "✅",
        "✅",
      ]);
    });
  });

  describe("plugins (fwai_plugins)", () => {
    const WRITES = ["kv_set", "kv_delete", "create_or_update", "set_enabled", "remove"];

    it("auto and full access read and write plugin data unasked, a scheduled task's run too", () => {
      for (const action of ["kv_list", "kv_get", "kv_set", "kv_delete"]) {
        const call = callOf("fwai_plugins", { action });
        for (const run of [{}, { unattended: true }, { subagent: true }]) {
          expect(row(call, run).slice(3), `${action} ${JSON.stringify(run)}`).toEqual(["✅", "✅"]);
        }
        // Below auto a person confirms it, so a scheduled task's run cannot.
        expect(row(call, { unattended: true }).slice(1, 3), action).toEqual(["❌", "❌"]);
      }
    });

    it("plan mode writes nothing", () => {
      for (const action of WRITES) {
        for (const runtimeMode of RUNTIME_MODE_ORDER) {
          expect(
            modeDecision({
              interactionMode: "plan",
              runtimeMode,
              unattended: false,
              subagent: false,
              call: callOf("fwai_plugins", { action }),
            }),
            `${action} ${runtimeMode}`,
          ).toEqual({ kind: "refuse", reason: "plan" });
        }
      }
    });

    it("another account's run is refused every action, and no group bot ever manages plugins", () => {
      expect(
        legacyTools(({ collaborator }) => collaborator === "refused").has("fwai_plugins"),
      ).toBe(true);
      for (const action of ["create_or_update", "set_enabled", "remove"]) {
        expect(botNeverPermission("fwai_plugins", { action }), action).toBe("fwai.plugins.manage");
      }
      for (const action of ["guide", "list", "get", "kv_list", "kv_get", "kv_set", "kv_delete"]) {
        expect(botNeverPermission("fwai_plugins", { action }), action).toBeUndefined();
      }
      // Bots may be granted the data permissions; reading it is a sensitive read.
      expect(FWAI_PERMISSIONS["fwai.plugins.manage"].bot).toBe("never");
      expect(FWAI_PERMISSIONS["fwai.plugins.data.read"]).toMatchObject({
        bot: "grantable",
        sensitiveRead: true,
      });
      expect(FWAI_PERMISSIONS["fwai.plugins.data.write"].bot).toBe("grantable");
      expect(FWAI_PERMISSIONS["fwai.plugins.read"].bot).toBe("grantable");
    });
  });

  it("plan mode is decided before the runtime mode", () => {
    const call = callOf("t3_theme_set");
    for (const runtimeMode of ["approval-required", "auto", "full-access"] as const) {
      expect(
        modeDecision({
          interactionMode: "plan",
          runtimeMode,
          unattended: false,
          subagent: false,
          call,
        }),
      ).toEqual({ kind: "refuse", reason: "plan" });
    }
  });
});

/** Every argument shape the table tells apart for one tool: each action, branch and argument. */
const argumentShapes = (rule: ToolPermissionRule): ReadonlyArray<Record<string, unknown>> => {
  const actions: ReadonlyArray<string | undefined> =
    rule.actions === undefined ? [undefined] : [undefined, ...Object.keys(rule.actions)];
  const branches: ReadonlyArray<string | undefined> =
    rule.branch === undefined ? [undefined] : [undefined, ...Object.keys(rule.branch.values)];
  const valueFor = (argument: ToolArgumentRule): unknown => {
    if (argument.nestedKey !== undefined) return { inner: { [argument.nestedKey]: "x" } };
    if (argument.includes !== undefined) return [argument.includes[0]];
    if (argument.keys !== undefined) return { [argument.keys[0]!]: "x" };
    return argument.equals ?? "x";
  };
  const extras: Array<Record<string, unknown>> = [{}];
  for (const argument of rule.arguments ?? []) {
    extras.push(
      argument.argument === "*"
        ? (valueFor(argument) as Record<string, unknown>)
        : { [argument.argument]: valueFor(argument) },
    );
  }
  extras.push(Object.assign({}, ...extras));
  for (const argument of rule.readsWithout?.arguments ?? []) extras.push({ [argument]: "x" });
  return actions.flatMap((action) =>
    branches.flatMap((branch) =>
      extras.map((extra) => ({
        ...extra,
        ...(action === undefined ? {} : { action }),
        ...(branch === undefined || rule.branch === undefined
          ? {}
          : { [rule.branch.argument]: branch }),
      })),
    ),
  );
};

const FACT_SETS: ReadonlyArray<ReadonlySet<ToolCondition>> = [
  new Set(),
  new Set(["gateway.notConnected", "settings.resetWidensProject", "thread.runtimeModeWidens"]),
];

const rank = (decision: ModeDecision) =>
  decision.kind === "refuse" ? 0 : decision.kind === "confirm" ? 1 : 2;

describe("modeDecision over the whole permission table", () => {
  const covered = Object.entries(TOOL_PERMISSIONS).filter(([, rule]) => rule.outsideIam !== true);
  const reached = new Set<ModeRow>();

  it.each(covered.map(([name, rule]) => ({ name, rule })))(
    "$name: covered, and plan ≤ supervised ≤ auto-accept-edits ≤ auto ≤ full access",
    ({ name, rule }) => {
      let calls = 0;
      for (const args of argumentShapes(rule)) {
        for (const facts of FACT_SETS) {
          if (resolveToolCall(name, args, facts) === undefined) continue;
          const call = modeCall(name, args, facts);
          expect(call, `${name} ${JSON.stringify(args)}`).toBeDefined();
          if (call === undefined) continue;
          calls += 1;
          reached.add(call.row);
          for (const subagent of [false, true]) {
            for (const unattended of [false, true]) {
              for (const broadestRuntimeMode of RUNTIME_MODE_ORDER) {
                const decide = (
                  interactionMode: ProviderInteractionMode,
                  runtimeMode: RuntimeMode,
                ) =>
                  rank(
                    modeDecision({
                      interactionMode,
                      runtimeMode,
                      subagent,
                      unattended,
                      broadestRuntimeMode,
                      call,
                    }),
                  );
                const ranks = RUNTIME_MODE_ORDER.map((mode) => decide("default", mode));
                const context = `${name} ${JSON.stringify(args)} subagent=${subagent} unattended=${unattended} broadest=${broadestRuntimeMode}`;
                for (const mode of RUNTIME_MODE_ORDER) {
                  expect(decide("plan", mode), context).toBeLessThanOrEqual(ranks[0]!);
                }
                for (let index = 1; index < ranks.length; index++) {
                  expect(ranks[index - 1]!, context).toBeLessThanOrEqual(ranks[index]!);
                }
              }
            }
          }
        }
      }
      expect(calls, `${name}: no call shape is covered`).toBeGreaterThan(0);
    },
  );

  it("reaches every row of the matrix", () => {
    // The table does not tell a named vault entry apart: the same permission, on its own row.
    reached.add(callOf("request_secret", { name: "github" }).row);
    expect([...reached].toSorted()).toEqual([...MODE_ROWS].toSorted());
  });
});
