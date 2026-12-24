import { fwaiPermissionDomain, fwaiPermissionSpec } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { COLLABORATOR_PERMISSIONS, collaboratorMayCall } from "./collaboratorRole.ts";

// The permissions design §12: the collaborator role leaves out environment configuration, project
// writes and deletes, everything in §3a, sensitive reads, approving for others and every ⛔.
describe("the collaborator role", () => {
  it("holds nothing a collaborator may never have", () => {
    for (const id of COLLABORATOR_PERMISSIONS) {
      const spec = fwaiPermissionSpec(id);
      expect(spec.bot, id).toBe("grantable");
      expect(spec.sensitiveRead, id).toBeUndefined();
      expect(spec.identity, id).toBeUndefined();
      expect(fwaiPermissionDomain(id), id).toBe("fwai");
    }
    for (const id of [
      "fwai.environment.read",
      "fwai.environment.configure",
      "fwai.mcpServers.configure",
      "fwai.projects.write",
      "fwai.projects.delete",
      "fwai.worktrees.write",
      "fwai.threads.approve",
      "fwai.threads.escalate",
      "fwai.threads.create",
      "fwai.threads.delete",
      "fwai.threads.rollback",
      "fwai.threads.share",
      "fwai.settings.read",
      "fwai.settings.security",
      "fwai.localExec.run",
      "fwai.schedules.webhook",
      "fwai.schedules.read",
      "fwai.schedules.write",
      "fwai.schedules.run",
      "fwai.agent.act",
      "fwai.projects.read",
      "fwai.browser.list",
      "fwai.browser.view",
      "fwai.browser.use",
      "fwai.browser.evaluate",
      "fwai.browser.upload",
      "fwai.devices.view",
      "fwai.devices.control",
      "fwai.secrets.list",
      "fwai.secrets.use",
      "fwai.pulls.write",
      "fwai.pulls.review",
      "fwai.pulls.approveWorkflows",
      "fwai.pulls.merge",
      "fwai.pulls.watch",
      "fwai.pulls.link",
      "fwai.pulls.configure",
      "fwai.ci.rerun",
      "fwai.issues.write",
      "fwai.issues.link",
    ] as const) {
      expect(COLLABORATOR_PERMISSIONS.has(id), id).toBe(false);
    }
  });

  it("refuses a call the table does not cover", () => {
    expect(collaboratorMayCall("not_a_tool", {})).toBe(false);
    expect(collaboratorMayCall("t3_thread_update", {}), "missing action").toBe(false);
    expect(collaboratorMayCall("t3_thread_update", { action: "nope" })).toBe(false);
    expect(collaboratorMayCall("t3_thread_read", { threadId: "t" })).toBe(true);
  });

  it("refuses raising a thread's run mode, and allows tightening it", () => {
    const args = { runtimeMode: "approval-required" };
    expect(collaboratorMayCall("t3_thread_configure", args)).toBe(true);
    expect(
      collaboratorMayCall("t3_thread_configure", args, new Set(["thread.runtimeModeWidens"])),
    ).toBe(false);
  });

  it("keeps refusing tools today's gate refuses by name, even with the role's permissions", () => {
    // These need only permissions the role holds; `legacy` is what refuses them until they are split.
    for (const [name, args] of [
      ["t3_thread_organize", { action: "status" }],
      ["t3_thread_organize", { action: "pin", threadId: "t" }],
      ["t3_thread_organize", { action: "settle", threadId: "t" }],
      ["t3_thread_organize", { action: "archive", threadId: "t" }],
      ["t3_thread_organize", { action: "move_workspace", threadId: "t" }],
      ["t3_thread_organize", { action: "stop_session", threadId: "t" }],
      ["fwai_thread_shares", { action: "list" }],
      ["fwai_thread_rollback", { action: "list" }],
      ["fwai_project_layout_commands", { action: "read" }],
      ["fwai_workflow_definitions", { action: "read" }],
      ["fwai_issue_update", { key: "7", title: "x" }],
    ] as const) {
      expect(collaboratorMayCall(name, args), `${name} ${args.action ?? ""}`).toBe(false);
    }
  });

  it("refuses sensitive reads, forks, schedules, forge writes, browser, devices and secrets", () => {
    for (const [name, args] of [
      ["fwai_credentials", { action: "read" }],
      ["fwai_vault", { action: "list" }],
      ["fwai_agent_sessions", { action: "scan" }],
      ["fwai_group_ai", { action: "list" }],
      ["fwai_chat_read", { action: "conversations" }],
      ["t3_thread_transfer", { action: "fork", threadId: "t" }],
      ["schedule_task", { prompt: "p", schedule: "daily" }],
      ["list_scheduled_tasks", {}],
      ["pull_request_merge", { url: "https://github.com/acme/app/pull/1" }],
      ["preview_open", { url: "http://localhost" }],
      ["device_open", { deviceId: "d" }],
      ["request_secret", { label: "token" }],
      ["t3_project_list", {}],
    ] as const) {
      expect(
        collaboratorMayCall(name, args),
        `${name} ${"action" in args ? args.action : ""}`,
      ).toBe(false);
    }
    expect(collaboratorMayCall("t3_thread_transfer", { action: "status" })).toBe(true);
    expect(collaboratorMayCall("pull_request_list", {})).toBe(true);
  });
});
