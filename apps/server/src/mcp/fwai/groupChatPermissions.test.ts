import { describe, expect, it } from "@effect/vitest";
import { chatBotPresetGrant, DEFAULT_CHAT_BOT_MACHINE_CEILING } from "@t3tools/contracts";

import { permissionsOf } from "../../chatBot/ChatBotGrants.ts";
import { GROUP_CHAT_TOOLS } from "./groupChatGate.ts";
import { groupCallDecision, standardBotPermissions } from "./groupChatPermissions.ts";

const standard = standardBotPermissions();
const developerGrant = chatBotPresetGrant("developer");
const developer = permissionsOf(
  developerGrant,
  developerGrant.chat,
  DEFAULT_CHAT_BOT_MACHINE_CEILING,
);
const decide = (
  name: string,
  args: Record<string, unknown> = {},
  overrides: Partial<Parameters<typeof groupCallDecision>[0]> = {},
) =>
  groupCallDecision({
    name,
    args,
    held: standard,
    runtimeMode: "full-access",
    reachesElsewhere: false,
    ...overrides,
  }).kind;

describe("a group chat run's calls, from the permission table and what the bot holds", () => {
  it("refuses ⛔ and uncovered calls, never asking the owner for them", () => {
    expect(decide("fwai_settings_update", { settings: { defaultRuntimeMode: "auto" } })).toBe(
      "refuse",
    );
    expect(decide("fwai_current_client")).toBe("refuse");
    expect(decide("fwai_usage", { action: "consume_reset_credit" })).toBe("refuse");
    expect(decide("preview_act", { action: "made-up" })).toBe("refuse");
    expect(decide("not_a_tool")).toBe("refuse");
  });

  it("runs what the default holds under full access; below it only reads and output", () => {
    expect(decide("device_open")).toBe("allow");
    expect(decide("html_preview")).toBe("allow");
    const supervised = { runtimeMode: "approval-required" as const };
    expect(decide("device_open", {}, supervised)).toBe("ask");
    expect(decide("html_preview", {}, supervised)).toBe("allow");
    expect(decide("list_issues", {}, supervised)).toBe("allow");
    expect(decide("fwai_issue_update", { key: "1" }, supervised)).toBe("ask");
  });

  it("denies what the bot does not hold under every preset: it asks apart, never in the call", () => {
    expect(decide("pull_request_merge")).toBe("denied");
    expect(decide("watch_pull_request")).toBe("denied");
    expect(decide("secret_list")).toBe("denied");
    const asDeveloper = { held: developer };
    // 开发 works a pull request through to merged in its own project.
    expect(decide("pull_request_merge", {}, asDeveloper)).toBe("allow");
    expect(decide("watch_pull_request", {}, asDeveloper)).toBe("allow");
    expect(decide("secret_list", {}, asDeveloper)).toBe("denied");
    // Held, but past this thread: 普通 cannot ask for that, so it is refused; 开发 asks.
    expect(decide("list_issues", {}, { reachesElsewhere: true })).toBe("refuse");
    expect(decide("list_issues", {}, { ...asDeveloper, reachesElsewhere: true })).toBe("ask");
    // Held, below full access: as the side chat's mode says (§7d), under every preset.
    expect(decide("device_open", {}, { runtimeMode: "approval-required" })).toBe("ask");
    expect(decide("device_open", {}, { runtimeMode: "auto" })).toBe("allow");
    const grant = chatBotPresetGrant("owner");
    const all = permissionsOf(grant, grant.chat, { fwai: grant.fwai, mcpServers: [] });
    expect(decide("pull_request_merge", {}, { held: all })).toBe("allow");
    // A grant never lifts the run mode.
    expect(decide("pull_request_merge", {}, { held: all, runtimeMode: "auto" })).toBe("ask");
  });

  it("refuses before any card in plan mode and for a scheduled request (§7d, §6a item 8)", () => {
    const plan = { interactionMode: "plan" as const };
    expect(decide("device_open", {}, plan)).toBe("refuse");
    expect(decide("html_preview", {}, plan)).toBe("allow");
    // Not held: denied (the bot asks apart), never a card plan mode would have to refuse.
    expect(decide("secret_list", {}, { held: developer, ...plan })).toBe("denied");
    const scheduled = { unattended: true, runtimeMode: "approval-required" as const };
    expect(decide("device_open", {}, scheduled)).toBe("refuse");
    expect(decide("list_issues", {}, scheduled)).toBe("allow");
    expect(decide("secret_list", {}, { held: developer, unattended: true })).toBe("denied");
    expect(decide("device_open", {}, { unattended: true })).toBe("allow");
  });

  it("judges each call by the facts found for it, not every fact a handler might find", () => {
    const grant = chatBotPresetGrant("owner");
    const all = permissionsOf(grant, grant.chat, { fwai: grant.fwai, mcpServers: [] });
    const narrow = permissionsOf(grant, grant.chat, {
      fwai: grant.fwai.filter((id) => id !== "fwai.threads.escalate"),
      mcpServers: [],
    });
    expect(decide("t3_thread_configure", { runtimeMode: "auto" }, { held: narrow })).toBe("allow");
    expect(
      decide(
        "t3_thread_configure",
        { runtimeMode: "full-access" },
        { held: narrow, facts: new Set(["thread.runtimeModeWidens"]) },
      ),
    ).toBe("denied");
    expect(
      decide(
        "t3_thread_configure",
        { runtimeMode: "full-access" },
        { held: all, facts: new Set(["thread.runtimeModeWidens"]) },
      ),
    ).toBe("allow");
  });

  it("runs a group task now only for a bot that manages them, and asks below full access", () => {
    const grant = chatBotPresetGrant("standard");
    const manager = permissionsOf(
      grant,
      [...grant.chat, "chat.schedules.manage"],
      DEFAULT_CHAT_BOT_MACHINE_CEILING,
    );
    const noManage = permissionsOf(
      grant,
      grant.chat.filter((id) => id !== "chat.schedules.manage"),
      DEFAULT_CHAT_BOT_MACHINE_CEILING,
    );
    expect(decide("run_scheduled_task_now", { taskId: "t" }, { held: noManage })).toBe("denied");
    expect(decide("run_scheduled_task_now", { taskId: "t" }, { held: manager })).toBe("allow");
    expect(
      decide("run_scheduled_task_now", { taskId: "t" }, { held: manager, runtimeMode: "auto" }),
    ).toBe("ask");
  });

  it("keeps the group side to the group's own tools, as the relay grants it", () => {
    expect(decide("fwai_chat_group_read")).toBe("denied");
    const grant = { ...chatBotPresetGrant("standard") };
    const reader = permissionsOf(
      grant,
      [...grant.chat, "chat.groups.read"],
      DEFAULT_CHAT_BOT_MACHINE_CEILING,
    );
    expect(decide("fwai_chat_group_read", {}, { held: reader })).toBe("allow");
    // The owner's own tool that edits group tasks needs chat.schedules.create: never the bot's.
    expect(decide("fwai_group_schedules", { action: "edit" })).toBe("refuse");
    expect(decide("fwai_group_schedules", { action: "edit" }, { held: developer })).toBe("refuse");
  });

  it("lets the group's own schedule tools follow the group side", () => {
    expect(decide("schedule_task", { prompt: "x" })).toBe("allow");
    const grant = chatBotPresetGrant("standard");
    const noTasks = permissionsOf(
      grant,
      grant.chat.filter((id) => !id.startsWith("chat.schedules.")),
      DEFAULT_CHAT_BOT_MACHINE_CEILING,
    );
    expect(decide("schedule_task", { prompt: "x" }, { held: noTasks })).toBe("denied");
    expect(decide("delete_scheduled_task", {}, { held: noTasks })).toBe("denied");
  });

  it("asks only manage to turn a group task off, and create for any other save", () => {
    const grant = chatBotPresetGrant("standard");
    const held = (chat: ReadonlyArray<string>) => ({
      held: permissionsOf(grant, chat as typeof grant.chat, DEFAULT_CHAT_BOT_MACHINE_CEILING),
    });
    const others = grant.chat.filter((id) => !id.startsWith("chat.schedules."));
    const manager = held([...others, "chat.schedules.manage"]);
    const maker = held([...others, "chat.schedules.create"]);
    const off = { scheduledTaskId: "t", enabled: false };
    expect(decide("schedule_task", off, manager)).toBe("allow");
    expect(decide("schedule_task", off, maker)).toBe("denied");
    // Turning it back on, or changing what it runs while turning it off, makes a task.
    expect(decide("schedule_task", { scheduledTaskId: "t", enabled: true }, manager)).toBe(
      "denied",
    );
    expect(decide("schedule_task", { ...off, prompt: "x" }, manager)).toBe("denied");
    expect(decide("schedule_task", { ...off, prompt: "x" }, maker)).toBe("allow");
  });

  it("lists a tool the default runs for any of its actions, not only with none", () => {
    for (const name of ["preview_act", "pull_request_update", "html_preview", "list_issues"]) {
      expect(GROUP_CHAT_TOOLS.has(name), name).toBe(true);
    }
    expect(GROUP_CHAT_TOOLS.has("pull_request_merge")).toBe(false);
    expect(GROUP_CHAT_TOOLS.has("secret_list")).toBe(false);
  });
});
