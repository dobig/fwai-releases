import { FWAI_PERMISSIONS, fwaiPermissionDomain, type FwaiPermissionId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { BOT_HIDDEN_TOOLS, botNeverPermission } from "./botNever.ts";
import { TOOL_PERMISSIONS } from "./toolPermissions.ts";

describe("what a group chat bot can never do", () => {
  it("hides the tools every call of which needs a ⛔ permission", () => {
    expect([...BOT_HIDDEN_TOOLS].toSorted()).toEqual([
      "fwai_account_environments",
      "fwai_chat_contacts",
      "fwai_chat_group",
      "fwai_chat_preferences",
      "fwai_chat_read",
      "fwai_chat_send",
      "fwai_client_connections",
      "fwai_cloud_environment",
      "fwai_current_client",
      "fwai_desktop_app",
      "fwai_desktop_browser",
      "fwai_link_activity",
      "fwai_link_assign",
      "fwai_link_peers",
      "fwai_plugin_call",
      "fwai_plugin_query",
      "fwai_privacy_consent",
      "fwai_provider_update",
      "fwai_thread_copy",
      "run_on_local",
      "t3_mcp_server_update",
      "t3_workflow",
      "t3_workflow_stop",
    ]);
  });

  it("hides every tool that needs only the account or the client", () => {
    const ownerOnly = (id: FwaiPermissionId) =>
      ["account", "client"].includes(fwaiPermissionDomain(id));
    for (const [name, rule] of Object.entries(TOOL_PERMISSIONS)) {
      const named = [
        ...rule.requires,
        ...Object.values(rule.actions ?? {}).flatMap((action) => action.requires),
        ...Object.values(rule.branch?.values ?? {}).flatMap((value) => value.requires),
      ];
      if (named.length > 0 && named.every(ownerOnly))
        expect(BOT_HIDDEN_TOOLS, name).toContain(name);
    }
    // Every ⛔ permission is one, so none of these needs an exception.
    for (const id of Object.keys(FWAI_PERMISSIONS) as Array<FwaiPermissionId>) {
      if (ownerOnly(id)) expect(FWAI_PERMISSIONS[id].bot, id).toBe("never");
    }
  });

  it("names the ⛔ permission a call of a tool a bot may otherwise use needs", () => {
    const calls: ReadonlyArray<readonly [string, Record<string, unknown>, FwaiPermissionId]> = [
      ["t3_pending_request", { action: "approve" }, "fwai.threads.approve"],
      ["fwai_thread_shares", { action: "approve" }, "fwai.shares.approve"],
      ["fwai_thread_shares", { action: "create_guest_link" }, "fwai.pairing.create"],
      ["fwai_thread_shares", { action: "org_requests" }, "account.sharing"],
      [
        "fwai_settings_update",
        { settings: { defaultRuntimeMode: "full-access" } },
        "fwai.settings.security",
      ],
      [
        "fwai_settings_update",
        { settings: { defaultProjectScripts: [] } },
        "fwai.settings.scripts",
      ],
      [
        "fwai_settings_update",
        { projectId: "project-1", reset: ["reviewGuidesEnabled", "defaultRuntimeMode"] },
        "fwai.settings.security",
      ],
      [
        "fwai_settings_update",
        { projectId: "project-1", reset: ["defaultProjectScripts"] },
        "fwai.settings.scripts",
      ],
      ["t3_thread_configure", { toolSwitches: {} }, "fwai.settings.security"],
      ["t3_thread_list", { sharedWithMe: true }, "account.sharing"],
      ["fwai_client_preferences_update", {}, "client.preferences"],
      ["fwai_client_preferences_read", { target: "current" }, "client.preferences"],
      ["fwai_provider_auth", { action: "sign_in" }, "account.providers.signIn"],
      ["fwai_provider_install", { action: "uninstall" }, "fwai.providers.install"],
      ["fwai_group_ai", { action: "approve" }, "chat.bots.approve"],
      ["fwai_group_ai", { action: "pause" }, "account.bots.manage"],
      ["fwai_agent_request", { cancelRequestId: "request-1" }, "account.personalAgent"],
      ["fwai_gateway", { action: "quota" }, "account.gateway"],
      ["fwai_vault", { action: "answer_approval" }, "fwai.vault.approve"],
      ["fwai_local_device", { action: "approve" }, "fwai.localExec.approve"],
      ["fwai_server_update", { action: "update" }, "fwai.server.restart"],
      ["fwai_usage", { action: "consume_reset_credit" }, "fwai.usage.spend"],
      ["schedule_task", { action: "rotate_webhook_token" }, "fwai.schedules.webhook"],
    ];
    for (const [name, args, permission] of calls) {
      expect(BOT_HIDDEN_TOOLS.has(name), name).toBe(false);
      expect(botNeverPermission(name, args), `${name} ${JSON.stringify(args)}`).toBe(permission);
    }
    // A fact the gate learns first: not connected, `connect` approves the sign-in as the account.
    expect(
      botNeverPermission("fwai_gateway", { action: "connect" }, new Set(["gateway.notConnected"])),
    ).toBe("account.gateway");
  });

  it("leaves the calls a bot may be granted, and calls the table does not cover, to the gate", () => {
    for (const [name, args] of [
      ["t3_pending_request", { action: "deny" }],
      ["fwai_thread_shares", { action: "share" }],
      ["fwai_settings_update", { settings: { reviewGuidesEnabled: true } }],
      ["fwai_settings_update", { projectId: "project-1", reset: ["reviewGuidesEnabled"] }],
      ["t3_thread_configure", { runtimeMode: "approval-required" }],
      ["fwai_client_preferences_update", { target: "all" }],
      ["fwai_provider_install", { action: "status" }],
      ["fwai_gateway", { action: "connect" }],
      ["schedule_task", {}],
      ["t3_pending_request", { action: 1 }],
      ["not_a_tool", {}],
    ] as const) {
      expect(botNeverPermission(name, args), `${name} ${JSON.stringify(args)}`).toBeUndefined();
    }
  });
});
