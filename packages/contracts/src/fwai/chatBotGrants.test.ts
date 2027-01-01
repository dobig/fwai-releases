import { describe, expect, it } from "vite-plus/test";

import {
  CHAT_BOT_CAPPABLE_PERMISSIONS,
  CHAT_BOT_DEVELOPER_MACHINE_EXTRAS,
  CHAT_BOT_MACHINE_PERMISSIONS,
  chatBotGroupCapAllows,
  chatBotGrantFromPolicy,
  chatBotGrantRefusal,
  chatBotGrantWithPolicy,
  chatBotMachinePermissions,
  chatBotPresetGrant,
  chatBotTopicRuntimeMode,
  chatBotUnconfirmedHighRisk,
  chatBotMachineCeilingWith,
  chatBotMachineOutsideCeiling,
  DEFAULT_CHAT_BOT_MACHINE_CEILING,
  normalizeChatBotGroupCap,
} from "./chatBotGrants.ts";
import { FWAI_PERMISSIONS } from "./permissions.ts";

describe("bot grants", () => {
  it("has three presets: 普通 is the catalog's default, 所有 every permission a bot may hold", () => {
    const standard = chatBotPresetGrant("standard");
    expect(standard.fwai).toContain("fwai.output.render");
    expect(standard.fwai).not.toContain("fwai.pulls.merge");
    expect(standard.fwai).not.toContain("fwai.mcp.external");
    expect(standard.chat).toEqual(
      expect.arrayContaining(["chat.messages.read", "chat.messages.send", "chat.bots.invoke"]),
    );
    expect(standard.chat).not.toContain("chat.groups.read");
    const developer = chatBotPresetGrant("developer");
    expect(developer.chat).toEqual(standard.chat);
    const extras = developer.fwai.filter((id) => !standard.fwai.includes(id));
    expect(extras).toEqual([
      "fwai.pulls.configure",
      "fwai.pulls.link",
      "fwai.pulls.merge",
      "fwai.pulls.watch",
      "fwai.worktrees.write",
    ]);
    expect(standard.fwai.every((id) => developer.fwai.includes(id))).toBe(true);
    expect(extras.every((id) => CHAT_BOT_MACHINE_PERMISSIONS.includes(id))).toBe(true);
    expect([...CHAT_BOT_DEVELOPER_MACHINE_EXTRAS].sort()).toEqual(extras);
    const owner = chatBotPresetGrant("owner");
    expect(owner.fwai).toEqual([...CHAT_BOT_MACHINE_PERMISSIONS].sort());
    expect(owner.fwai.some((id) => FWAI_PERMISSIONS[id].bot === "never")).toBe(false);
    expect(owner.chat).not.toContain("chat.bots.approve");
    expect(owner.chat).not.toContain("chat.schedules.confirm");
  });

  it("converts an older policy: full access is 开发 with full-access side chats, never merging", () => {
    const converted = chatBotGrantFromPolicy({
      fullAccess: true,
      runtimeModeCeiling: "auto",
      allowSchedules: false,
    });
    expect(converted).toMatchObject({
      preset: "developer",
      runtimeMode: "full-access",
      converted: "fullAccess",
    });
    expect(converted.fwai).toEqual(chatBotPresetGrant("standard").fwai);
    expect(converted.fwai).not.toContain("fwai.pulls.merge");
    expect(converted.chat).not.toContain("chat.schedules.create");
    expect(
      chatBotGrantFromPolicy({ runtimeModeCeiling: "auto", allowSchedules: true }),
    ).toMatchObject({ preset: "standard", runtimeMode: "auto" });
  });

  it("wants 开发's ★ pull request permissions confirmed, from 普通 or for a new bot", () => {
    const developer = chatBotPresetGrant("developer");
    const high = ["fwai.pulls.configure", "fwai.pulls.merge"] as const;
    expect(chatBotUnconfirmedHighRisk(undefined, developer)).toEqual(high);
    expect(chatBotUnconfirmedHighRisk(chatBotPresetGrant("standard"), developer)).toEqual(high);
    expect(chatBotUnconfirmedHighRisk(undefined, developer, high)).toEqual([]);
    // A stored 开发 grant keeps what it holds: nothing new to confirm.
    expect(chatBotUnconfirmedHighRisk(developer, developer)).toEqual([]);
  });

  it("refuses ⛔ permissions and wants every added ★ one confirmed by itself", () => {
    expect(chatBotGrantRefusal({ chat: ["chat.bots.approve"], fwai: [] })).toBe("not_grantable");
    expect(chatBotGrantRefusal({ chat: [], fwai: ["fwai.settings.security"] })).toBe(
      "not_grantable",
    );
    const standard = chatBotPresetGrant("standard");
    // The default's own ★ (browser, devices, pull requests) need nothing more.
    expect(chatBotUnconfirmedHighRisk(undefined, standard)).toEqual([]);
    const more = {
      ...standard,
      fwai: [...standard.fwai, "fwai.pulls.merge" as const, "fwai.threads.read" as const],
      mcpServers: ["linear"],
    };
    expect(chatBotUnconfirmedHighRisk(standard, more)).toEqual([
      "fwai.mcp.external",
      "fwai.pulls.merge",
    ]);
    expect(chatBotUnconfirmedHighRisk(standard, more, ["fwai.pulls.merge"])).toEqual([
      "fwai.mcp.external",
    ]);
    // Kept, not added: nothing to confirm again.
    expect(chatBotUnconfirmedHighRisk(more, more)).toEqual([]);
  });

  it("holds the machine side within the cap, MCP servers only with fwai.mcp.external", () => {
    const grant = {
      ...chatBotPresetGrant("owner"),
      mcpServers: ["linear", "sentry"],
    };
    const capped = chatBotMachinePermissions(grant, DEFAULT_CHAT_BOT_MACHINE_CEILING);
    expect([...capped.fwai].sort()).toEqual([...DEFAULT_CHAT_BOT_MACHINE_CEILING.fwai].sort());
    expect(capped.mcpServers.size).toBe(0);
    const opened = chatBotMachinePermissions(grant, {
      fwai: [...DEFAULT_CHAT_BOT_MACHINE_CEILING.fwai, "fwai.mcp.external"],
      mcpServers: ["linear"],
    });
    expect([...opened.mcpServers]).toEqual(["linear"]);
  });

  it("defaults the ceiling to every machine permission a bot may ask for, grown only by adding", () => {
    expect(DEFAULT_CHAT_BOT_MACHINE_CEILING.fwai).toEqual([...CHAT_BOT_MACHINE_PERMISSIONS].sort());
    expect(
      DEFAULT_CHAT_BOT_MACHINE_CEILING.fwai.some((id) => FWAI_PERMISSIONS[id].bot === "never"),
    ).toBe(false);
    const low = { fwai: ["fwai.threads.read" as const], mcpServers: [] };
    const grant = {
      fwai: ["fwai.threads.read" as const, "fwai.threads.stop" as const],
      mcpServers: ["a"],
    };
    expect(chatBotMachineOutsideCeiling(grant, low)).toEqual({
      fwai: ["fwai.threads.stop"],
      mcpServers: ["a"],
    });
    expect(chatBotMachineCeilingWith(low, { fwai: ["fwai.threads.stop"], mcpServers: [] })).toEqual(
      {
        fwai: ["fwai.threads.read", "fwai.threads.stop"],
        mcpServers: [],
      },
    );
  });

  it("sets the side chat's mode from the grant, up or down from the bound thread's", () => {
    expect(chatBotTopicRuntimeMode("full-access", "approval-required")).toBe("full-access");
    expect(chatBotTopicRuntimeMode("approval-required", "full-access")).toBe("approval-required");
    expect(chatBotTopicRuntimeMode("auto", "auto-accept-edits")).toBe("auto-accept-edits");
    expect(chatBotTopicRuntimeMode(null, "auto")).toBe("auto");
  });

  it("an older client's policy makes a 普通 grant 开发 only when it turns full access on", () => {
    const standard = chatBotPresetGrant("standard");
    const on = { fullAccess: true, runtimeModeCeiling: null, allowSchedules: true };
    expect(chatBotGrantWithPolicy(standard, on, { fullAccess: false }).preset).toBe("developer");
    // Already on: the owner chose 普通 since, and a write that leaves it on keeps that.
    expect(chatBotGrantWithPolicy(standard, on, { fullAccess: true }).preset).toBe("standard");
  });

  it("a group cap of every cappable permission is none, and never lets a bot hold ⛔ ones", () => {
    expect(normalizeChatBotGroupCap([...CHAT_BOT_CAPPABLE_PERMISSIONS].toReversed())).toBeNull();
    expect(normalizeChatBotGroupCap(["chat.messages.read", "chat.bots.approve"])).toEqual([]);
    expect(chatBotGroupCapAllows(null, "chat.messages.read")).toBe(true);
    expect(chatBotGroupCapAllows([], "chat.messages.read")).toBe(true);
    expect(chatBotGroupCapAllows(null, "chat.bots.approve")).toBe(false);
    expect(chatBotGroupCapAllows(["chat.bots.approve"], "chat.bots.approve")).toBe(false);
    expect(chatBotGroupCapAllows(null, "chat.messages.send")).toBe(true);
    expect(chatBotGroupCapAllows(["chat.messages.attach"], "chat.messages.send")).toBe(false);
  });
});
