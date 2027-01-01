import { expect, it } from "@effect/vitest";
import {
  FWAI_PERMISSION_IDS,
  FwaiNotificationAction,
  type FwaiPermissionId,
  ServerSettingsPatch,
  fwaiPermissionDomain,
} from "@t3tools/contracts";
import {
  FWAI_CHAT_ACCOUNT_TOOLS,
  FWAI_OWNER_OPS_TOOLS,
  FWAI_RUN_ON_LOCAL_TOOL,
  agentMcpToolName,
  mcpToolNameResolver,
} from "@t3tools/shared/fwaiMcpNames";
import * as Effect from "effect/Effect";
import { McpServer } from "effect/ai";
import { describe } from "vite-plus/test";

import * as FwaiMcpToolList from "../../../../testkit/fwai/FwaiMcpToolList.ts";
import { HIDDEN_SETTING_KEYS } from "../settings/agentSettings.ts";
import {
  SECURITY_SETTING_KEYS,
  TOOL_PERMISSIONS,
  executionSide,
  legacyTools,
  requiredPermissions,
  resolveToolCall,
  toolAccess,
  toolPermissionRule,
  toolRulePermissions,
} from "./toolPermissions.ts";

// Registered outside `layerTools`: the cloud's tool, and the deferred listing's two.
const REGISTERED_ELSEWHERE = [FWAI_RUN_ON_LOCAL_TOOL, "tool_search", "tool_call"];

// Permissions no MCP tool maps to: the relay's group side, provider capabilities, and WS RPCs.
const NOT_TOOL_PERMISSIONS: ReadonlySet<FwaiPermissionId> = new Set([
  "chat.groups.update",
  "chat.groups.delete",
  "chat.groups.transfer",
  "chat.roles.set",
  "chat.members.invite",
  "chat.members.remove",
  "chat.invitations.manage",
  "chat.links.manage",
  "chat.messages.recall",
  "chat.bots.configure",
  "chat.bots.pause",
  "chat.bots.cap",
  "chat.deliveries.cancel",
  "chat.chains.stop",
  "chat.schedules.confirm",
  "chat.schedules.manage",
  "fwai.threads.import",
  "fwai.mcp.external",
  "fwai.skills.use",
  "fwai.workspace.read",
  "fwai.workspace.write",
  "fwai.shell.exec",
  "fwai.host.read",
  "fwai.network.egress",
]);

// The gates' lists before they came from the table, as they were.
const BEFORE_GROUP_CHAT_TOOLS = [
  "orchestrator_capabilities",
  "delegate_task",
  "task_status",
  "task_cancel",
  "tool_search",
  "tool_call",
  "t3_background_wait",
  "t3_submit_output",
  "send_to_user",
  "t3_worktree_handoff",
  "t3_worktree_list",
  "t3_worktree_status",
  "preview_open",
  "preview_navigate",
  "preview_snapshot",
  "preview_act",
  "preview_evaluate",
  "preview_wait_for",
  "preview_resize",
  "preview_set_appearance",
  "preview_status",
  "preview_dialog",
  "preview_recording_start",
  "preview_recording_stop",
  "t3_preview_close",
  "device_list",
  "device_open",
  "device_screenshot",
  "device_close",
  "pull_request_create",
  "pull_request_list",
  "pull_request_read",
  "pull_request_update",
  "pull_request_review",
  "pull_request_respond",
  "read_pull_request_guide",
  "list_thread_pull_requests",
  "ci_logs",
  "ci_rerun",
  "create_issue",
  "read_issue",
  "list_issues",
  "comment_on_issue",
  "set_issue_state",
  "link_issue",
  "unlink_issue",
  "list_thread_issues",
  "fwai_chat_mention",
  "fwai_chat_history",
  "fwai_chat_attachment",
  "fwai_chat_attach",
  "fwai_chat_resolve",
  "schedule_task",
  "list_scheduled_tasks",
  "delete_scheduled_task",
];

const BEFORE_FULL_ACCESS_ONLY = [
  ...BEFORE_GROUP_CHAT_TOOLS.filter(
    (name) =>
      name.startsWith("preview_") || name.startsWith("t3_preview_") || name.startsWith("device_"),
  ),
  "pull_request_create",
  "pull_request_update",
  "pull_request_review",
  "pull_request_respond",
  "ci_rerun",
  "create_issue",
  "comment_on_issue",
  "set_issue_state",
];

const BEFORE_FULL_ACCESS_IN_THREAD = [
  "html_preview",
  "html_render",
  "link_pull_request",
  "link_pull_requests",
  "unlink_pull_request",
  "unlink_pull_requests",
  "watch_pull_request",
  "unwatch_pull_request",
  "pull_request_merge",
  "write_pull_request_guides",
  "t3_attachment_prepare_upload",
  "t3_attachment_discard",
];

const BEFORE_OWNER_ENVIRONMENT_TOOLS = new Set([
  "fwai_link_group",
  "fwai_project_from_thread",
  "fwai_project_layout_commands",
  "fwai_project_publish",
  "fwai_thread_copy",
  "fwai_workflow_definitions",
]);

const beforeCollaboratorRefused = (name: string) =>
  name.startsWith("fwai_agent_") ||
  name.startsWith("fwai_job") ||
  name === "fwai_lookup_gate" ||
  name.startsWith("fwai_client_preferences_") ||
  name.startsWith("fwai_provider_") ||
  name === "fwai_vault" ||
  name === "fwai_credentials" ||
  name === "fwai_desktop" ||
  name === "fwai_desktop_app" ||
  name === "fwai_desktop_browser" ||
  name === "fwai_client_connections" ||
  name === "fwai_current_client" ||
  name === "fwai_cloud_environment" ||
  name === "fwai_account_environments" ||
  name === "fwai_connect" ||
  name === "fwai_personal_agent" ||
  name === "fwai_local_device" ||
  name === "fwai_local_device_settings" ||
  name === "fwai_usage" ||
  name === "fwai_gateway" ||
  name.startsWith("fwai_group_") ||
  name.startsWith("fwai_sync_") ||
  BEFORE_OWNER_ENVIRONMENT_TOOLS.has(name) ||
  FWAI_OWNER_OPS_TOOLS.has(name) ||
  FWAI_CHAT_ACCOUNT_TOOLS.has(name) ||
  name === "fwai_thread_shares" ||
  name === "fwai_thread_rollback" ||
  name === "fwai_privacy_consent" ||
  name === "fwai_issue_update" ||
  name === "t3_thread_organize" ||
  name === "t3_thread_launch" ||
  name === "create_threads" ||
  name === "fwai_settings_read" ||
  name === "fwai_settings_update" ||
  name === "fwai_keybindings" ||
  name === "fwai_plugins" ||
  name === "fwai_plugin_query" ||
  name === "fwai_plugin_call";

// `fwai_settings_update` fields an agent writes with `fwai.settings.write` alone.
const ORDINARY_SETTING_KEYS = [
  "setModelFavorites",
  "setModelsHidden",
  "setProviderModelOrder",
  "favorites",
  "providerModelPreferences",
  "worktreeCleanup",
  "storageCleanup",
  "worktreesDirectory",
  "fastWorktreeCheckout",
  "responseStreamingMode",
  "enableProviderUpdateChecks",
  "usageModelFilter",
  "continueThreadsAfterServerUpdate",
  "keepAwakeWhileAgentsWork",
  "speechModelId",
  "speechAcceleration",
  "speechModelUnloadTimeout",
  "speechProjectCustomWords",
  "speechPostProcessingModelSelection",
  "defaultAutoPull",
  "defaultModelSelection",
  "fallbackModelSelection",
  "sidebarAutoSettleAfterDays",
  "idleCompaction",
  "sidebarAutoSettleKeepPullRequests",
  "sidebarAutoSettleOnMerge",
  "autoResumeLimitedThreads",
  "snoozeLimitedThreads",
  "snoozePresets",
  "hiddenThreadTags",
  "hideTaggedThreads",
  "workflowSkippedRunsKept",
  "promptSuggestionsEnabled",
  "backgroundCompactionEnabled",
  "dismissedMcpSignIns",
  "backgroundActivity",
  "automaticGitFetchInterval",
  "providerHealthRefreshInterval",
  "environmentIcon",
  "environmentName",
  "defaultThreadEnvMode",
  "newWorktreesStartFromOrigin",
  "worktreeSubmodules",
  "addProjectBaseDirectory",
  "ghqCloneLayout",
  "textGenerationModelSelection",
  "threadTitleInstructions",
  "branchNamingMode",
  "branchNamePrefix",
  "branchNameInstructions",
  "removeAgentCreditsOnMerge",
  "sourceControlWritingStyle",
  "sourceControlWriterModelSelection",
  "reviewGuidesEnabled",
  "reviewGuideModelSelection",
  "reviewGuideInstructions",
  "pullRequestMergeMethod",
  "offeredSourceControlProviders",
  "usageHistoryRetentionDays",
  "usagePriceOverrides",
  "usageModelAliases",
];

const sorted = (names: Iterable<string>) => [...names].toSorted();

interface JsonSchema {
  readonly type?: string;
  readonly enum?: ReadonlyArray<unknown>;
  readonly anyOf?: ReadonlyArray<JsonSchema>;
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly required?: ReadonlyArray<string>;
}

const actionsOf = (schema: JsonSchema) => {
  const action = schema.properties?.action;
  return action?.type === "string" && action.enum !== undefined
    ? (action.enum as ReadonlyArray<string>)
    : undefined;
};

const mentionsKey = (value: unknown, key: string): boolean =>
  Array.isArray(value)
    ? value.some((item) => mentionsKey(item, key))
    : typeof value === "object" && value !== null
      ? Object.entries(value).some(([name, entry]) => name === key || mentionsKey(entry, key))
      : false;

const TABLE = Object.keys(TOOL_PERMISSIONS);
const resolveTable = mcpToolNameResolver(TABLE);

it.layer(FwaiMcpToolList.layerRegisteredTools)("the tool permission table", (it) => {
  const registered = Effect.gen(function* () {
    const mcp = yield* McpServer.McpServer;
    return mcp.tools.map(({ tool }) => ({
      name: tool.name,
      internal: resolveTable(tool.name),
      schema: tool.inputSchema as JsonSchema,
    }));
  });

  it.effect("covers every registered tool, and only those", () =>
    Effect.gen(function* () {
      const tools = yield* registered;
      expect(
        tools.filter((tool) => tool.internal === undefined).map((tool) => tool.name),
        "Add these tools to TOOL_PERMISSIONS",
      ).toEqual([]);
      const known = new Set([...tools.map((tool) => tool.name), ...REGISTERED_ELSEWHERE]);
      expect(
        TABLE.filter((name) => !known.has(agentMcpToolName(name))),
        "No tool is registered under these",
      ).toEqual([]);
    }),
  );

  it.effect("covers every action, and only those", () =>
    Effect.gen(function* () {
      for (const tool of yield* registered) {
        const rule = toolPermissionRule(tool.internal ?? tool.name)!;
        const actions = actionsOf(tool.schema);
        expect(sorted(Object.keys(rule.actions ?? {})), tool.name).toEqual(sorted(actions ?? []));
        if (rule.defaultAction !== undefined) {
          expect(actions, tool.name).toContain(rule.defaultAction);
        }
        const optional = actions !== undefined && !(tool.schema.required ?? []).includes("action");
        expect(
          [rule.defaultAction, rule.noAction].filter((given) => given !== undefined).length,
          `${tool.name}: a call without an action needs exactly one of defaultAction / noAction`,
        ).toBe(optional ? 1 : 0);
      }
    }),
  );

  it.effect("names only arguments the tool takes, and every one that takes a secret", () =>
    Effect.gen(function* () {
      for (const tool of yield* registered) {
        const rule = toolPermissionRule(tool.internal ?? tool.name)!;
        for (const argument of rule.arguments ?? []) {
          if (argument.argument !== "*") {
            expect(Object.keys(tool.schema.properties ?? {}), tool.name).toContain(
              argument.argument,
            );
          }
          for (const action of argument.actions ?? []) {
            expect(Object.keys(rule.actions ?? {}), tool.name).toContain(action);
          }
        }
        for (const condition of rule.conditions ?? []) {
          for (const action of condition.actions ?? []) {
            expect(Object.keys(rule.actions ?? {}), tool.name).toContain(action);
          }
        }
        const takesSecret = (rule.arguments ?? []).some(
          (argument) =>
            argument.nestedKey === "secretRef" && argument.requires.includes("fwai.secrets.use"),
        );
        expect(takesSecret, tool.name).toBe(mentionsKey(tool.schema, "secretRef"));
      }
    }),
  );

  it.effect("maps every value of an enum branch, and only those", () =>
    Effect.gen(function* () {
      for (const tool of yield* registered) {
        const name = tool.internal ?? tool.name;
        const { branch, actions } = toolPermissionRule(name)!;
        if (branch === undefined) continue;
        const property = tool.schema.properties?.[branch.argument];
        const values = (property?.enum ?? property?.anyOf?.flatMap((one) => one.enum ?? [])) as
          | ReadonlyArray<string>
          | undefined;
        expect(values, `${name} ${branch.argument}`).toBeDefined();
        expect(sorted(Object.keys(branch.values)), name).toEqual(sorted(values!));
        expect(values, name).toContain(branch.absent);
        for (const value of values!) {
          for (const action of Object.keys(actions ?? { "": null })) {
            const args = { [branch.argument]: value, ...(action === "" ? {} : { action }) };
            expect(
              requiredPermissions(name, args)?.size ?? 0,
              `${name} ${action} ${value}`,
            ).toBeGreaterThan(0);
          }
        }
      }
    }),
  );

  it.effect("needs at least one permission for every tool and action", () =>
    Effect.gen(function* () {
      for (const tool of yield* registered) {
        const name = tool.internal ?? tool.name;
        const rule = toolPermissionRule(name)!;
        if (rule.outsideIam === true) {
          expect(requiredPermissions(name, {}), name).toBeUndefined();
          continue;
        }
        const calls: ReadonlyArray<{ readonly action?: string }> = [
          ...(rule.actions === undefined || rule.noAction !== undefined ? [{}] : []),
          ...Object.keys(rule.actions ?? {}).map((action) => ({ action })),
        ];
        for (const args of calls) {
          expect(
            requiredPermissions(name, args)?.size ?? 0,
            `${name} ${args.action ?? ""}`,
          ).toBeGreaterThan(0);
          expect(toolAccess(name, args), `${name} ${args.action ?? ""}`).toBeDefined();
        }
      }
    }),
  );
});

describe("the tool permission table", () => {
  it("uses every tool permission in the catalog", () => {
    const used = new Set<FwaiPermissionId>();
    for (const rule of Object.values(TOOL_PERMISSIONS)) {
      for (const permission of toolRulePermissions(rule)) used.add(permission);
    }
    expect(sorted(FWAI_PERMISSION_IDS.filter((id) => !used.has(id)))).toEqual(
      sorted(NOT_TOOL_PERMISSIONS),
    );
  });

  it("gives today's gates the lists they had", () => {
    expect(
      sorted(
        legacyTools(({ groupChat }) => groupChat === "listed" || groupChat === "listedFullAccess"),
      ),
    ).toEqual(sorted(BEFORE_GROUP_CHAT_TOOLS));
    expect(sorted(legacyTools(({ groupChat }) => groupChat === "listedFullAccess"))).toEqual(
      sorted(BEFORE_FULL_ACCESS_ONLY),
    );
    expect(sorted(legacyTools(({ groupChat }) => groupChat === "inThreadFullAccess"))).toEqual(
      sorted(BEFORE_FULL_ACCESS_IN_THREAD),
    );
    expect(sorted(legacyTools(({ collaborator }) => collaborator === "refused"))).toEqual(
      sorted(TABLE.filter(beforeCollaboratorRefused)),
    );
  });

  it("maps the owner's chat account tools to account.chat permissions alone", () => {
    const chatAccount = TABLE.filter((name) => {
      const rule = TOOL_PERMISSIONS[name]!;
      const permissions = toolRulePermissions(rule);
      return permissions.length > 0 && permissions.every((id) => id.startsWith("account.chat."));
    });
    expect(sorted(chatAccount)).toEqual(sorted(FWAI_CHAT_ACCOUNT_TOOLS));
    for (const name of FWAI_OWNER_OPS_TOOLS) {
      expect(TOOL_PERMISSIONS[name]?.legacy?.collaborator, name).toBe("refused");
    }
  });

  it("keeps account and client permissions off every gate's list", () => {
    for (const [name, rule] of Object.entries(TOOL_PERMISSIONS)) {
      const domains = new Set(toolRulePermissions(rule).map(fwaiPermissionDomain));
      if (domains.has("account") || domains.has("client")) {
        expect(rule.legacy?.groupChat, name).toBeUndefined();
      }
    }
  });

  it("classifies every settings field an agent may write", () => {
    expect(SECURITY_SETTING_KEYS.filter((key) => HIDDEN_SETTING_KEYS.includes(key))).toEqual([]);
    expect(
      sorted(
        Object.keys(ServerSettingsPatch.fields).filter((key) => !HIDDEN_SETTING_KEYS.includes(key)),
      ),
      "Add a new settings field to ORDINARY_SETTING_KEYS or SECURITY_SETTING_KEYS",
    ).toEqual(
      sorted([...ORDINARY_SETTING_KEYS, ...SECURITY_SETTING_KEYS, "defaultProjectScripts"]),
    );
  });

  it("treats every notification action as a sync's held deletions", () => {
    expect(sorted(FwaiNotificationAction.literals)).toEqual([
      "confirmDeletions",
      "discardDeletions",
    ]);
  });

  it("maps fwai_plugins' ten actions to the plugin permissions, none for other accounts' runs", () => {
    const expected: Record<string, readonly [FwaiPermissionId, string]> = {
      guide: ["fwai.plugins.read", "reads"],
      list: ["fwai.plugins.read", "reads"],
      get: ["fwai.plugins.read", "reads"],
      kv_list: ["fwai.plugins.data.read", "reads"],
      kv_get: ["fwai.plugins.data.read", "reads"],
      kv_set: ["fwai.plugins.data.write", "writes"],
      kv_delete: ["fwai.plugins.data.write", "writes"],
      create_or_update: ["fwai.plugins.manage", "writesEnvironment"],
      set_enabled: ["fwai.plugins.manage", "writesEnvironment"],
      remove: ["fwai.plugins.manage", "writesEnvironment"],
    };
    expect(sorted(Object.keys(TOOL_PERMISSIONS.fwai_plugins?.actions ?? {}))).toEqual(
      sorted(Object.keys(expected)),
    );
    for (const [action, [permission, access]] of Object.entries(expected)) {
      expect(requiredPermissions("fwai_plugins", { action }), action).toEqual(
        new Set([permission]),
      );
      expect(toolAccess("fwai_plugins", { action }), action).toBe(access);
    }
    expect(requiredPermissions("fwai_plugins", {})).toBeUndefined();
    expect(TOOL_PERMISSIONS.fwai_plugins?.legacy).toEqual({ collaborator: "refused" });
  });

  it("adds what actions and arguments need to the tool's own", () => {
    expect(requiredPermissions("preview_act", { action: "click" })).toEqual(
      new Set(["fwai.browser.use"]),
    );
    expect(requiredPermissions("preview_act", { action: "upload", paths: ["/a"] })).toEqual(
      new Set(["fwai.browser.use", "fwai.browser.upload"]),
    );
    expect(requiredPermissions("preview_act", { action: "type", secretRef: "ref" })).toEqual(
      new Set(["fwai.browser.use", "fwai.secrets.use"]),
    );
    expect(
      requiredPermissions("t3_mcp_server_update", {
        name: "x",
        server: { headers: { Authorization: { secretRef: "ref" } } },
      }),
    ).toEqual(new Set(["fwai.mcpServers.configure", "fwai.secrets.use"]));
    expect(requiredPermissions("fwai_settings_update", { settings: { favorites: [] } })).toEqual(
      new Set(["fwai.settings.write"]),
    );
    expect(
      requiredPermissions("fwai_settings_update", {
        settings: { defaultRuntimeMode: "full-access", defaultProjectScripts: [] },
      }),
    ).toEqual(new Set(["fwai.settings.write", "fwai.settings.security", "fwai.settings.scripts"]));
    expect(
      requiredPermissions(
        "fwai_settings_update",
        { reset: ["x"] },
        new Set(["settings.resetWidensProject"]),
      ),
    ).toEqual(new Set(["fwai.settings.write", "fwai.settings.security"]));
    expect(
      requiredPermissions(
        "t3_thread_configure",
        { threadId: "t", runtimeMode: "full-access", toolSwitches: {} },
        new Set(["thread.runtimeModeWidens"]),
      ),
    ).toEqual(
      new Set(["fwai.threads.configure", "fwai.threads.escalate", "fwai.settings.security"]),
    );
    expect(
      requiredPermissions("t3_thread_configure", {
        threadId: "t",
        runtimeMode: "approval-required",
      }),
    ).toEqual(new Set(["fwai.threads.configure"]));
    expect(requiredPermissions("t3_thread_configure", { threadId: "t" })).toEqual(
      new Set(["fwai.threads.read"]),
    );
    expect(requiredPermissions("fwai_client_preferences_update", {})).toEqual(
      new Set(["client.preferences"]),
    );
    expect(requiredPermissions("fwai_client_preferences_update", { target: "all" })).toEqual(
      new Set(["fwai.settings.write"]),
    );
    for (const action of ["read", "set"]) {
      expect(requiredPermissions("fwai_privacy_consent", { action, target: "all" })).toEqual(
        new Set(["fwai.privacy.all"]),
      );
      expect(requiredPermissions("fwai_privacy_consent", { action })).toEqual(
        new Set(["client.privacy"]),
      );
    }
    expect(requiredPermissions("t3_pending_request", { action: "approve" })).toEqual(
      new Set(["fwai.threads.approve"]),
    );
    expect(requiredPermissions("t3_pending_request", { action: "deny" })).toEqual(
      new Set(["fwai.threads.answer"]),
    );
    expect(requiredPermissions("fwai_thread_shares", { action: "approve" })).toEqual(
      new Set(["fwai.shares.approve"]),
    );
    expect(requiredPermissions("fwai_thread_shares", { action: "revoke" })).toEqual(
      new Set(["fwai.threads.share"]),
    );
    expect(requiredPermissions("fwai_group_ai", { action: "list" })).toEqual(
      new Set(["fwai.groupAi.read"]),
    );
    expect(requiredPermissions("t3_project_update", { projectId: "p", scripts: [] })).toEqual(
      new Set(["fwai.projects.write", "fwai.settings.scripts"]),
    );
    expect(requiredPermissions("t3_project_create", { title: "x" })).toEqual(
      new Set(["fwai.projects.write"]),
    );
    expect(requiredPermissions("pull_request_update", { action: "approve-workflows" })).toEqual(
      new Set(["fwai.pulls.approveWorkflows"]),
    );
    expect(
      requiredPermissions("pull_request_update", { action: "approve-workflows", state: "closed" }),
    ).toEqual(new Set(["fwai.pulls.approveWorkflows", "fwai.pulls.write"]));
    expect(requiredPermissions("fwai_thread_shares", {})).toEqual(new Set(["fwai.threads.read"]));
    expect(requiredPermissions("t3_worktree_status", { action: "add_repository" })).toEqual(
      new Set(["fwai.worktrees.write"]),
    );
    expect(requiredPermissions("t3_thread_list", { sharedWithMe: true })).toEqual(
      new Set(["fwai.threads.read", "account.sharing"]),
    );
    expect(requiredPermissions("fwai_gateway", { action: "connect" })).toEqual(
      new Set(["fwai.gateway.configure"]),
    );
    expect(
      requiredPermissions("fwai_gateway", { action: "connect" }, new Set(["gateway.notConnected"])),
    ).toEqual(new Set(["fwai.gateway.configure", "account.gateway"]));
    expect(requiredPermissions("pull_request_update", { title: "x" })).toEqual(
      new Set(["fwai.pulls.write"]),
    );
  });

  it("reads null as the tool does, as an argument left out", () => {
    for (const [name, args, without] of [
      ["fwai_thread_shares", { action: null }, {}],
      ["fwai_privacy_consent", { action: "set", target: null }, { action: "set" }],
      ["schedule_task", { action: null, scheduledTaskId: null }, {}],
      ["t3_thread_configure", { modelSelection: null }, {}],
    ] as const) {
      expect(resolveToolCall(name, args), name).toEqual(resolveToolCall(name, without));
    }
    // Here null is a value: it clears the setting.
    expect(toolAccess("t3_thread_configure", { gatewayProjectId: null })).toBe("writesThreads");
  });

  it("covers no call outside the table", () => {
    expect(requiredPermissions("t3_not_a_tool", {})).toBeUndefined();
    expect(requiredPermissions("toString", {})).toBeUndefined();
    expect(requiredPermissions("t3_feedback", {})).toBeUndefined();
    expect(requiredPermissions("t3_thread_group", { action: "group" })).toBeUndefined();
    expect(requiredPermissions("fwai_vault", { action: "export_all" })).toBeUndefined();
    expect(requiredPermissions("fwai_vault", { action: "__proto__" })).toBeUndefined();
    expect(requiredPermissions("fwai_vault", {})).toBeUndefined();
    expect(requiredPermissions("fwai_chat_send", {})).toBeUndefined();
    expect(requiredPermissions("fwai_vault", { action: ["list"] })).toBeUndefined();
    expect(requiredPermissions("fwai_thread_shares", { action: 1 })).toBeUndefined();
    expect(
      requiredPermissions("fwai_client_preferences_read", { target: "other" }),
    ).toBeUndefined();
    expect(requiredPermissions("fwai_client_preferences_update", { target: 1 })).toBeUndefined();
    expect(
      requiredPermissions("fwai_privacy_consent", { action: "set", target: "everyone" }),
    ).toBeUndefined();
    expect(toolAccess("fwai_vault", { action: "export_all" })).toBeUndefined();
    expect(executionSide("t3_not_a_tool", {})).toBeUndefined();
  });

  it("reads a null optional action, branch or argument as an omitted one (#946)", () => {
    for (const [name, rule] of Object.entries(TOOL_PERMISSIONS)) {
      if (rule.actions !== undefined && (rule.defaultAction ?? rule.noAction) !== undefined) {
        expect(resolveToolCall(name, { action: null }), name).toEqual(resolveToolCall(name, {}));
      }
      const branch = rule.branch?.argument;
      if (branch === undefined) continue;
      for (const action of rule.actions === undefined ? [undefined] : Object.keys(rule.actions)) {
        const base = action === undefined ? {} : { action };
        expect(resolveToolCall(name, { ...base, [branch]: null }), `${name} ${action}`).toEqual(
          resolveToolCall(name, base),
        );
      }
    }
    expect(requiredPermissions("fwai_thread_shares", { action: null })).toEqual(
      new Set(["fwai.threads.read"]),
    );
    expect(requiredPermissions("pull_request_update", { action: null, title: "x" })).toEqual(
      new Set(["fwai.pulls.write"]),
    );
    expect(requiredPermissions("t3_project_create", { scripts: null })).toEqual(
      requiredPermissions("t3_project_create", {}),
    );
    expect(toolAccess("schedule_task", { scheduledTaskId: null, prompt: "x" })).toBe(
      "startsThreads",
    );
    // Inside `settings` a null is a value the field takes: it still writes that field.
    expect(
      requiredPermissions("fwai_settings_update", { settings: { observability: null } }),
    ).toContain("fwai.settings.security");
  });

  it("reads t3_thread_configure's null as clearing a setting only where it does (#946)", () => {
    const { readsWithout } = toolPermissionRule("t3_thread_configure")!;
    for (const argument of readsWithout!.arguments) {
      const clears = readsWithout!.nullIsValue?.includes(argument) === true;
      expect(toolAccess("t3_thread_configure", { threadId: "t", [argument]: null }), argument).toBe(
        clears ? "writesThreads" : "reads",
      );
    }
    expect(readsWithout!.nullIsValue).toEqual(["gatewayProjectId", "limitRecovery"]);
    expect(requiredPermissions("t3_thread_configure", { gatewayProjectId: null })).toEqual(
      new Set(["fwai.threads.configure"]),
    );
    expect(requiredPermissions("t3_thread_configure", { runtimeMode: null })).toEqual(
      new Set(["fwai.threads.read"]),
    );
  });

  it("follows the handlers' access declarations", () => {
    expect(toolAccess("t3_thread_configure", { threadId: "t" })).toBe("reads");
    expect(toolAccess("t3_thread_configure", { threadId: "t", modelSelection: {} })).toBe(
      "writesThreads",
    );
    expect(toolAccess("t3_thread_configure", { threadId: "t", limitRecovery: null })).toBe(
      "writesThreads",
    );
    expect(toolAccess("schedule_task", { prompt: "x", schedule: {} })).toBe("startsThreads");
    expect(toolAccess("schedule_task", { scheduledTaskId: "s", prompt: "x" })).toBe("writes");
    expect(
      toolAccess("schedule_task", { action: "webhook_deliveries", scheduledTaskId: "s" }),
    ).toBe("reads");
    expect(toolAccess("t3_thread_list", {})).toBe("readsHistory");
    expect(toolAccess("t3_thread_list", { sharedWithMe: true })).toBe("reads");
    expect(toolAccess("pull_request_update", { title: "x" })).toBe("writesWithCapability");
  });

  it("says where each call runs", () => {
    expect(executionSide("t3_thread_read", { threadId: "t" })).toBe("S");
    expect(executionSide("t3_thread_list", { sharedWithMe: true })).toBe("OC");
    expect(executionSide("fwai_client_preferences_read", {})).toBe("OC");
    expect(executionSide("fwai_client_preferences_read", { target: "all" })).toBe("S");
    expect(executionSide("fwai_privacy_consent", { action: "read", target: "all" })).toBe("S");
    expect(executionSide("fwai_desktop", { action: "network" })).toBe("H");
    expect(executionSide(FWAI_RUN_ON_LOCAL_TOOL, { command: "ls" })).toBe("S/L");
    expect(executionSide("fwai_sync_snapshots", { action: "restore" })).toBe("S");
    expect(executionSide("fwai_group_schedules", { action: "edit" })).toBe("S");
    expect(executionSide("fwai_group_schedules", { action: "confirm" })).toBe("OC");
    expect(executionSide("fwai_gateway", { action: "connect" })).toBe("S");
    expect(
      executionSide("fwai_gateway", { action: "connect" }, new Set(["gateway.notConnected"])),
    ).toBe("OC");
    expect(executionSide("fwai_agent_request", { cancelRequestId: "r" })).toBe("OC");
    for (const [name, rule] of Object.entries(TOOL_PERMISSIONS)) {
      const domains = new Set(toolRulePermissions(rule).map(fwaiPermissionDomain));
      if (domains.size === 1 && (domains.has("account") || domains.has("client"))) {
        expect(rule.side, name).toBe("OC");
      }
    }
  });
});
