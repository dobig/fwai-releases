import {
  CHAT_BOT_DEVELOPER_MACHINE_EXTRAS,
  chatBotPresetGrant,
  DEFAULT_CHAT_BOT_MACHINE_CEILING,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  type ChatBotGrantBase,
  chatBotGrantConfirmNeeded,
  chatBotCeilingDraft,
  chatBotCeilingDraftChanged,
  chatBotCeilingDraftDefault,
  chatBotCeilingDraftIsDefault,
  chatBotCeilingEditorActions,
  chatBotCeilingDraftWith,
  chatBotCeilingUnconfirmed,
  chatBotGrantCeilingAdds,
  chatBotGrantDraft,
  chatBotGrantDraftConfirmed,
  chatBotGrantDraftRebased,
  chatBotGrantDraftSaved,
  chatBotGrantDraftWith,
  chatBotGrantDraftWithoutUnconfirmed,
  chatBotGrantDraftWithPreset,
  chatBotGrantSections,
  chatBotGrantServers,
  chatBotGrantUnconfirmed,
  chatBotGrantWriteOf,
  chatBotNewGrantBase,
  chatBotOwnerMayLend,
  chatBotPolicyOfWrite,
} from "./fwaiChatBotGrantEditor.ts";
import { chatBotCeilingPickerGranted } from "./fwaiChatBotPermissionPicker.ts";

const member = { role: "member" as const, permissions: undefined };

const existing = (overrides: Partial<ChatBotGrantBase> = {}): ChatBotGrantBase => ({
  grant: chatBotPresetGrant("standard"),
  ceiling: DEFAULT_CHAT_BOT_MACHINE_CEILING,
  machineEditable: true,
  ownerMay: chatBotOwnerMayLend(member),
  groupCap: null,
  ...overrides,
});

describe("a group AI's permissions draft", () => {
  it("marks what the group's cap turns off, still editable, and counts only what is in effect", () => {
    const base = existing({ groupCap: ["chat.messages.attach"] });
    const draft = chatBotGrantDraft(base);
    const group = chatBotGrantSections(draft, base).find((section) => section.id === "group")!;
    const item = (id: string) => group.items.find((entry) => entry.id === id)!;
    expect(item("chat.messages.send")).toMatchObject({
      checked: true,
      block: null,
      groupCapOff: true,
    });
    expect(item("chat.messages.attach").groupCapOff).toBe(false);
    // Every bot holds `chat.messages.read`, whatever the cap.
    expect(item("chat.messages.read").groupCapOff).toBe(false);
    // Unticked items and items the owner may not lend are not marked.
    expect(item("chat.groups.read")).toMatchObject({ checked: false, groupCapOff: false });
    expect(item("chat.members.remove")).toMatchObject({ block: "owner_lacks", groupCapOff: false });
    const checked = group.items.filter((entry) => entry.checked);
    expect(group.inEffect).toBe(
      checked.filter(
        (entry) => entry.id === "chat.messages.read" || entry.id === "chat.messages.attach",
      ).length,
    );
    // The owner may still narrow it; the stored grant is written as they leave it.
    const off = chatBotGrantDraftWith(draft, base, "chat.messages.send", false);
    expect(chatBotGrantWriteOf(off, base).grant.chat).not.toContain("chat.messages.send");
    expect(chatBotGrantWriteOf(draft, base).grant.chat).toContain("chat.messages.send");
    const uncapped = chatBotGrantSections(draft, existing()).find((s) => s.id === "group")!;
    expect(uncapped.inEffect).toBe(checked.length);
    expect(uncapped.items.some((entry) => entry.groupCapOff)).toBe(false);
  });

  it("asks to confirm 开发's ★ pull request permissions, and 普通 takes all five away", () => {
    const base = existing();
    const developer = chatBotGrantDraftWithPreset(chatBotGrantDraft(base), base, "developer");
    const pending = chatBotGrantUnconfirmed(developer, base);
    expect(pending).toEqual(["fwai.pulls.configure", "fwai.pulls.merge"]);
    const confirmed = chatBotGrantDraftConfirmed(developer, pending);
    expect(chatBotGrantUnconfirmed(confirmed, base)).toEqual([]);
    const write = chatBotGrantWriteOf(confirmed, base);
    expect(write.grant).toMatchObject({
      preset: "developer",
      fwai: chatBotPresetGrant("developer").fwai,
    });
    expect(write.confirmHighRisk).toEqual(pending);
    // The default ceiling holds every one: nothing to add there.
    expect(write.ceilingAdd).toBeNull();
    const saved = existing({ grant: write.grant });
    const back = chatBotGrantDraftWithPreset(chatBotGrantDraft(saved), saved, "standard");
    const write2 = chatBotGrantWriteOf(back, saved);
    expect(write2.grant.fwai).toEqual(chatBotPresetGrant("standard").fwai);
    for (const id of CHAT_BOT_DEVELOPER_MACHINE_EXTRAS) expect(write2.grant.fwai).not.toContain(id);
    // One of them turned off alone, the rest stay.
    const noWatch = chatBotGrantDraftWith(
      chatBotGrantDraft(saved),
      saved,
      "fwai.pulls.watch",
      false,
    );
    expect(chatBotGrantWriteOf(noWatch, saved).grant.fwai).toEqual(
      write.grant.fwai.filter((id) => id !== "fwai.pulls.watch"),
    );
  });

  it("reads a 开发 grant stored before the preset held pull requests as it is", () => {
    const stored = { ...chatBotPresetGrant("standard"), preset: "developer" as const };
    const base = existing({ grant: stored });
    const draft = chatBotGrantDraft(base);
    expect(draft).toMatchObject({ preset: "developer", fwai: stored.fwai });
    expect(chatBotGrantWriteOf(draft, base).grant.fwai).toEqual(stored.fwai);
  });

  it("forgets confirmations a new preset no longer holds", () => {
    const base = existing();
    const owner = chatBotGrantDraftWithPreset(chatBotGrantDraft(base), base, "owner");
    const confirmed = chatBotGrantDraftConfirmed(owner, chatBotGrantUnconfirmed(owner, base));
    expect(confirmed.confirmed.length).toBeGreaterThan(0);
    const standard = chatBotGrantDraftWithPreset(confirmed, base, "standard");
    const held = new Set<string>([...standard.chat, ...standard.fwai]);
    expect(standard.confirmed.every((id) => held.has(id))).toBe(true);
    expect(standard.confirmed.length).toBeLessThan(confirmed.confirmed.length);
  });

  it("keeps what a member owner cannot do themselves off and fixed", () => {
    const base = chatBotNewGrantBase(member, null, DEFAULT_CHAT_BOT_MACHINE_CEILING);
    const sections = chatBotGrantSections(chatBotGrantDraft(base), base);
    const group = sections.find((section) => section.id === "group")!;
    const item = (id: string) => group.items.find((entry) => entry.id === id)!;
    expect(item("chat.members.remove").block).toBe("owner_lacks");
    // What the owner holds over their own bot is lent whatever the role.
    expect(item("chat.schedules.create").block).toBeNull();
    expect(item("chat.messages.read")).toMatchObject({ checked: true, block: "always" });
    // ⛔ permissions are not listed.
    expect(group.items.some((entry) => entry.id === "chat.bots.approve")).toBe(false);
    const all = sections.flatMap((section) => section.items.map((entry) => entry.id));
    expect(all).not.toContain("fwai.mcpServers.configure");
    expect(all).toContain("fwai.settings.read");
  });

  it("asks to confirm a ★ permission once, and sends the confirmation", () => {
    const base = existing();
    const draft = chatBotGrantDraft(base);
    const next = chatBotGrantDraftWith(draft, base, "fwai.threads.message", true);
    expect(chatBotGrantConfirmNeeded(draft, base, next)).toEqual(["fwai.threads.message"]);
    const confirmed = chatBotGrantDraftConfirmed(next, ["fwai.threads.message"]);
    expect(chatBotGrantUnconfirmed(confirmed, base)).toEqual([]);
    const write = chatBotGrantWriteOf(confirmed, base);
    expect(write.grant.fwai).toContain("fwai.threads.message");
    // The default ceiling holds it already: nothing to add there.
    expect(write.ceilingAdd).toBeNull();
    expect(write.confirmHighRisk).toEqual(["fwai.threads.message"]);
  });

  it("adds to the ceiling only what is newly granted past it, confirmed", () => {
    const grant = {
      ...chatBotPresetGrant("standard"),
      fwai: ["fwai.threads.read" as const, "fwai.threads.stop" as const],
    };
    // The owner lowered the ceiling below what the grant held.
    const base = existing({ grant, ceiling: { fwai: ["fwai.threads.read"], mcpServers: [] } });
    const draft = chatBotGrantDraft(base);
    expect(draft.fwai).toEqual(["fwai.threads.read", "fwai.threads.stop"]);
    const work = () =>
      chatBotGrantSections(next, base).find((section) => section.id === "machineWork")!;
    let next = draft;
    const item = (id: string) => work().items.find((entry) => entry.id === id)!;
    expect(item("fwai.threads.stop")).toMatchObject({ ceilingOff: true, ceilingAdds: false });
    expect(item("fwai.threads.read")).toMatchObject({ ceilingOff: false, ceilingAdds: false });
    expect(work().inEffect).toBe(1);
    // Saving as it is adds nothing: the stop stays outside, not in effect.
    expect(chatBotGrantWriteOf(draft, base).ceilingAdd).toBeNull();
    next = chatBotGrantDraftWith(draft, base, "fwai.threads.message", true);
    expect(item("fwai.threads.message")).toMatchObject({ ceilingAdds: true, ceilingOff: false });
    expect(chatBotGrantCeilingAdds(next, base)).toEqual({
      fwai: ["fwai.threads.message"],
      mcpServers: [],
    });
    expect(chatBotGrantUnconfirmed(next, base)).toEqual(["fwai.threads.message"]);
    const write = chatBotGrantWriteOf(
      chatBotGrantDraftConfirmed(next, ["fwai.threads.message"]),
      base,
    );
    expect(write.ceilingAdd).toEqual({ fwai: ["fwai.threads.message"], mcpServers: [] });
    expect(write.confirmHighRisk).toEqual(["fwai.threads.message"]);
  });

  it("adds a new bot's grant past the ceiling, and its new MCP servers", () => {
    const base = chatBotNewGrantBase(member, null, { fwai: [], mcpServers: [] });
    let draft = chatBotGrantDraft(base);
    draft = chatBotGrantDraftWith(draft, base, "fwai.mcp.external", true);
    draft = { ...draft, mcpServers: ["github"] };
    const add = chatBotGrantCeilingAdds(draft, base)!;
    expect(add.fwai).toContain("fwai.mcp.external");
    expect(add.fwai).toContain("fwai.attachments.send");
    expect(add.mcpServers).toEqual(["github"]);
    // A computer whose ceiling cannot be read leaves the machine side as the preset's.
    expect(chatBotNewGrantBase(member, null, null).machineEditable).toBe(false);
  });

  it("marks each MCP server outside the ceiling as kept or added, like a permission", () => {
    const grant = {
      ...chatBotPresetGrant("developer"),
      fwai: ["fwai.mcp.external" as const],
      mcpServers: ["linear"],
    };
    const base = existing({
      grant,
      ceiling: { fwai: ["fwai.mcp.external"], mcpServers: ["github"] },
    });
    const draft = { ...chatBotGrantDraft(base), mcpServers: ["github", "linear", "sentry"] };
    expect(chatBotGrantServers(draft, base, ["github", "linear", "sentry", "slack"])).toEqual([
      { name: "github", checked: true, ceilingOff: false, ceilingAdds: false },
      { name: "linear", checked: true, ceilingOff: true, ceilingAdds: false },
      { name: "sentry", checked: true, ceilingOff: false, ceilingAdds: true },
      { name: "slack", checked: false, ceilingOff: false, ceilingAdds: false },
    ]);
    // Not editable from here: a new one is outside, not added.
    expect(
      chatBotGrantServers(draft, { ...base, machineEditable: false }, ["sentry"])[0],
    ).toMatchObject({ ceilingOff: true, ceilingAdds: false });
  });

  it("leaves the machine side as stored while the environment cannot be changed", () => {
    const grant = { ...chatBotPresetGrant("standard"), fwai: ["fwai.threads.read" as const] };
    const base = existing({ grant, ceiling: null, machineEditable: false });
    const draft = chatBotGrantDraft(base);
    expect(chatBotGrantDraftWith(draft, base, "fwai.threads.stop", true)).toBe(draft);
    const owner = chatBotGrantDraftWithPreset(draft, base, "owner");
    expect(owner.fwai).toEqual(["fwai.threads.read"]);
    const write = chatBotGrantWriteOf(owner, base);
    expect(write.grant.fwai).toEqual(["fwai.threads.read"]);
    expect(write.ceilingAdd).toBeNull();
    const sections = chatBotGrantSections(owner, base);
    expect(sections.find((section) => section.id === "machineWork")?.readonly).toBe(true);
  });

  it("drops the ★ permissions of a preset the owner did not confirm", () => {
    const base = existing({
      ownerMay: chatBotOwnerMayLend({ role: "owner", permissions: undefined }),
    });
    const owner = chatBotGrantDraftWithPreset(chatBotGrantDraft(base), base, "owner");
    const pending = chatBotGrantUnconfirmed(owner, base);
    expect(pending).toContain("chat.groups.update");
    expect(pending).toContain("fwai.shell.exec");
    const settled = chatBotGrantDraftWithoutUnconfirmed(
      chatBotGrantDraftConfirmed(owner, ["fwai.shell.exec"]),
      base,
    );
    expect(settled.fwai).toContain("fwai.shell.exec");
    expect(settled.chat).not.toContain("chat.groups.update");
    expect(chatBotGrantUnconfirmed(settled, base)).toEqual([]);
    // What is not ★ stays.
    expect(settled.fwai).toContain("fwai.threads.read");
  });

  it("lists each permission once across its sections", () => {
    const base = existing();
    const ids = chatBotGrantSections(chatBotGrantDraft(base), base).flatMap((section) =>
      section.items.map((entry) => entry.id),
    );
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.filter((id) => id === "chat.messages.read")).toHaveLength(1);
  });

  it("keeps the stored MCP servers while the environment cannot be changed", () => {
    const grant = {
      ...chatBotPresetGrant("standard"),
      fwai: ["fwai.mcp.external" as const],
      mcpServers: ["github", "linear"],
    };
    const base = existing({ grant, ceiling: null, machineEditable: false });
    const draft = chatBotGrantDraftWithPreset(chatBotGrantDraft(base), base, "developer");
    const write = chatBotGrantWriteOf(draft, base);
    expect(write.grant.fwai).toEqual(["fwai.mcp.external"]);
    expect(write.grant.mcpServers).toEqual(["github", "linear"]);
    expect(write.ceilingAdd).toBeNull();
  });

  it("forgets a confirmation once the permission is off or saved", () => {
    const base = existing();
    const on = chatBotGrantDraftConfirmed(
      chatBotGrantDraftWith(chatBotGrantDraft(base), base, "fwai.threads.message", true),
      ["fwai.threads.message"],
    );
    const off = chatBotGrantDraftWith(on, base, "fwai.threads.message", false);
    expect(off.confirmed).toEqual([]);
    expect(chatBotGrantWriteOf(off, base).confirmHighRisk).toEqual([]);
    expect(chatBotGrantDraftSaved(on).confirmed).toEqual([]);
  });

  it("rebases the machine side on a ceiling read later, keeping group edits", () => {
    const grant = { ...chatBotPresetGrant("standard"), fwai: ["fwai.threads.read" as const] };
    const readonly = existing({ grant, ceiling: null, machineEditable: false });
    const edited = chatBotGrantDraftWith(
      chatBotGrantDraft(readonly),
      readonly,
      "chat.schedules.manage",
      true,
    );
    const rebased = chatBotGrantDraftRebased(edited, existing({ grant }));
    expect(rebased.chat).toContain("chat.schedules.manage");
    expect(rebased.fwai).toEqual(["fwai.threads.read"]);
  });

  it("sends the old policy switches the grant reads as, for an older relay", () => {
    const grant = { ...chatBotPresetGrant("developer"), runtimeMode: "full-access" as const };
    const policy = chatBotPolicyOfWrite(
      { mentionPolicy: "selected", selectedUserIds: [], concurrentDeliveries: 3 },
      grant,
    );
    expect(policy).toMatchObject({
      mentionPolicy: "selected",
      concurrentDeliveries: 3,
      fullAccess: true,
      runtimeModeCeiling: null,
      allowSchedules: grant.chat.includes("chat.schedules.create"),
    });
  });
});

describe("the machine ceiling in settings", () => {
  it("resets a stored ceiling that equals the default, so it follows the default again", () => {
    const stored = DEFAULT_CHAT_BOT_MACHINE_CEILING;
    expect(chatBotCeilingEditorActions(stored, null, true)).toEqual({
      canReset: false,
      canSave: false,
    });
    expect(chatBotCeilingEditorActions(stored, null, false)).toEqual({
      canReset: true,
      canSave: false,
    });
    const reset = chatBotCeilingDraftDefault(chatBotCeilingDraft(stored));
    expect(chatBotCeilingEditorActions(stored, reset, false)).toEqual({
      canReset: false,
      canSave: true,
    });
    const lowered = chatBotCeilingDraftWith(reset, "fwai.shell.exec", false);
    expect(chatBotCeilingEditorActions(stored, lowered, true)).toEqual({
      canReset: true,
      canSave: true,
    });
  });

  it("asks to confirm only the ★ permissions it adds, and resets to the default", () => {
    const stored = { fwai: ["fwai.threads.read" as const], mcpServers: [] };
    const draft = chatBotCeilingDraft(stored);
    expect(chatBotCeilingDraftChanged(stored, draft)).toBe(false);
    const lowered = chatBotCeilingDraftWith(draft, "fwai.threads.read", false);
    expect(chatBotCeilingUnconfirmed(stored, lowered)).toEqual([]);
    expect(chatBotCeilingDraftChanged(stored, lowered)).toBe(true);
    const raised = chatBotCeilingDraftWith(draft, "fwai.threads.message", true);
    expect(chatBotCeilingUnconfirmed(stored, raised)).toEqual(["fwai.threads.message"]);
    const reset = chatBotCeilingDraftDefault(draft);
    expect(reset.ceiling).toEqual(DEFAULT_CHAT_BOT_MACHINE_CEILING);
    expect(chatBotCeilingDraftIsDefault(draft)).toBe(false);
    expect(chatBotCeilingDraftIsDefault(reset)).toBe(true);
    expect(chatBotCeilingUnconfirmed(stored, reset)).toContain("fwai.shell.exec");
    expect(chatBotCeilingPickerGranted(draft).map((entry) => entry.id)).toEqual([
      "fwai.threads.read",
    ]);
    // Its MCP servers go with fwai.mcp.external.
    const servers = chatBotCeilingDraft({ fwai: ["fwai.mcp.external"], mcpServers: ["github"] });
    expect(chatBotCeilingDraftWith(servers, "fwai.mcp.external", false).ceiling.mcpServers).toEqual(
      [],
    );
  });
});
