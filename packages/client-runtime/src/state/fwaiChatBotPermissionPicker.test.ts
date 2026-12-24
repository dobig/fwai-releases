import { chatBotPresetGrant, DEFAULT_CHAT_BOT_MACHINE_CEILING } from "@t3tools/contracts";
import { FWAI_PERMISSION_DESCRIPTIONS } from "@t3tools/shared/fwaiPermissionsCopy";
import { mSource } from "gt-i18n";
import type { M } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  type ChatBotGrantBase,
  chatBotCeilingDraft,
  chatBotGrantDraft,
  chatBotGrantDraftWithPreset,
  chatBotGrantUnconfirmed,
  chatBotOwnerMayLend,
} from "./fwaiChatBotGrantEditor.ts";
import {
  CHAT_BOT_PICKER_NO_FILTER,
  type ChatBotPickerFilter,
  chatBotCeilingPickerGranted,
  chatBotCeilingPickerResults,
  chatBotGrantPickerGranted,
  chatBotGrantPickerResults,
  chatBotPermissionSection,
  chatBotPickerActive,
} from "./fwaiChatBotPermissionPicker.ts";

const admin = { role: "admin" as const, permissions: undefined };
const member = { role: "member" as const, permissions: undefined };

const base = (overrides: Partial<ChatBotGrantBase> = {}): ChatBotGrantBase => ({
  grant: chatBotPresetGrant("standard"),
  ceiling: DEFAULT_CHAT_BOT_MACHINE_CEILING,
  machineEditable: true,
  ownerMay: chatBotOwnerMayLend(admin),
  groupCap: null,
  ...overrides,
});

const query = (text: string): ChatBotPickerFilter => ({
  ...CHAT_BOT_PICKER_NO_FILTER,
  query: text,
});

const find = <A extends { readonly id: string }>(results: ReadonlyArray<A>, id: string) =>
  results.find((result) => result.id === id);

describe("the permission picker", () => {
  it("finds a permission by a tool that needs it, or its purpose in the reader's language", () => {
    const b = base();
    const draft = chatBotGrantDraft(b);
    const byTool = chatBotGrantPickerResults(draft, b, query("theme_set"));
    expect(find(byTool, "fwai.environment.configure")).toMatchObject({
      unavailable: null,
      tools: ["fwai_code_theme_set"],
    });
    const zh = ((message: Parameters<M>[0]) =>
      message === FWAI_PERMISSION_DESCRIPTIONS["fwai.environment.configure"]
        ? "修改环境的偏好和主题。"
        : mSource(message)) as M;
    const byPurpose = chatBotGrantPickerResults(draft, b, query("主题"), zh);
    expect(byPurpose.map((result) => result.id)).toEqual(["fwai.environment.configure"]);
    // Every word must match; the id matches too.
    expect(
      chatBotGrantPickerResults(draft, b, query("environment theme")).map((r) => r.id),
    ).toContain("fwai.environment.configure");
    expect(chatBotGrantPickerResults(draft, b, query("theme nonsense-word"))).toEqual([]);
  });

  it("lists nothing until searched or filtered, and what is granted as granted", () => {
    expect(chatBotPickerActive(CHAT_BOT_PICKER_NO_FILTER)).toBe(false);
    expect(chatBotPickerActive(query("  "))).toBe(false);
    expect(chatBotPickerActive({ ...CHAT_BOT_PICKER_NO_FILTER, preset: "developer" })).toBe(true);
    const b = base();
    const draft = chatBotGrantDraft(b);
    const all = chatBotGrantPickerResults(draft, b, CHAT_BOT_PICKER_NO_FILTER);
    for (const id of [...draft.chat, ...draft.fwai, "chat.messages.read"]) {
      expect(find(all, id)).toMatchObject({ granted: true, unavailable: null });
    }
    // Granted ones follow what can be added and come before what cannot.
    const kinds = all.map((result) => (result.granted ? 1 : result.unavailable === null ? 0 : 2));
    expect(kinds).toEqual([...kinds].sort());
  });

  it("finds the account and client side, never given to an AI, only without a group", () => {
    const b = base();
    const draft = chatBotGrantDraft(b);
    expect(
      find(chatBotGrantPickerResults(draft, b, query("gateway")), "account.gateway"),
    ).toMatchObject({ section: null, granted: false, unavailable: "never" });
    const grouped = chatBotGrantPickerResults(draft, b, {
      ...query("gateway"),
      section: "machineOps",
    });
    expect(find(grouped, "account.gateway")).toBeUndefined();
    const ceiling = chatBotCeilingPickerResults(
      chatBotCeilingDraft(DEFAULT_CHAT_BOT_MACHINE_CEILING),
      query("client.browser"),
    );
    expect(find(ceiling, "client.browser")?.unavailable).toBe("never");
  });

  it("fills a preset within the group's cap, asking to confirm nothing it holds back", () => {
    const b = base({ groupCap: ["chat.messages.send"] });
    const owner = chatBotGrantDraftWithPreset(chatBotGrantDraft(b), b, "owner");
    expect(owner.chat).toEqual(["chat.messages.read", "chat.messages.send"]);
    expect(chatBotGrantUnconfirmed(owner, b).some((id) => id.startsWith("chat."))).toBe(false);
  });

  it("greys what cannot be added, with why, after what can", () => {
    const b = base({ ownerMay: chatBotOwnerMayLend(member), groupCap: ["chat.messages.send"] });
    const draft = { ...chatBotGrantDraft(b), chat: [] };
    const results = chatBotGrantPickerResults(draft, b, CHAT_BOT_PICKER_NO_FILTER);
    expect(find(results, "fwai.workflows.run")?.unavailable).toBe("never");
    expect(find(results, "chat.bots.approve")?.unavailable).toBe("never");
    expect(find(results, "chat.groups.update")?.unavailable).toBe("owner_lacks");
    expect(find(results, "chat.messages.attach")?.unavailable).toBe("group_cap");
    expect(find(results, "chat.messages.send")?.unavailable).toBeNull();
    const firstGrey = results.findIndex((result) => result.unavailable !== null);
    expect(results.slice(firstGrey).every((result) => result.unavailable !== null)).toBe(true);

    const away = base({ machineEditable: false });
    const machine = chatBotGrantPickerResults(chatBotGrantDraft(away), away, query("fwai.shell"));
    expect(machine.every((result) => result.unavailable === "machine_readonly")).toBe(true);
  });

  it("filters by group and by preset", () => {
    const b = base();
    const draft = { ...chatBotGrantDraft(b), chat: [], fwai: [] };
    const ops = chatBotGrantPickerResults(draft, b, {
      ...CHAT_BOT_PICKER_NO_FILTER,
      section: "machineOps",
    });
    expect(ops.length).toBeGreaterThan(0);
    expect(ops.every((result) => chatBotPermissionSection(result.id) === "machineOps")).toBe(true);
    expect(find(ops, "fwai.settings.read")).toBeDefined();
    const standard = chatBotPresetGrant("standard");
    const preset = chatBotGrantPickerResults(draft, b, {
      ...CHAT_BOT_PICKER_NO_FILTER,
      preset: "standard",
    });
    expect(preset.map((result) => result.id).sort()).toEqual(
      [...new Set([...standard.chat, "chat.messages.read", ...standard.fwai])].sort(),
    );
  });

  it("lists what is granted, reading messages always on and fixed", () => {
    const b = base();
    const granted = chatBotGrantPickerGranted(chatBotGrantDraft(b), b);
    expect(granted[0]).toMatchObject({ id: "chat.messages.read", block: "always" });
    expect(granted.every((item) => item.checked)).toBe(true);
    const standard = chatBotPresetGrant("standard");
    expect(granted.map((item) => item.id).sort()).toEqual(
      [...new Set([...standard.chat, "chat.messages.read", ...standard.fwai])].sort(),
    );
  });

  it("adds to a ceiling only the machine side", () => {
    const draft = chatBotCeilingDraft({ fwai: ["fwai.threads.read"], mcpServers: [] });
    expect(chatBotCeilingPickerGranted(draft).map((item) => item.id)).toEqual([
      "fwai.threads.read",
    ]);
    const results = chatBotCeilingPickerResults(draft, CHAT_BOT_PICKER_NO_FILTER);
    expect(find(results, "fwai.threads.read")?.granted).toBe(true);
    expect(results.every((result) => result.section !== "group")).toBe(true);
    expect(find(results, "fwai.workflows.run")?.unavailable).toBe("never");
    expect(find(results, "fwai.tasks.cancel")?.unavailable).toBeNull();
  });
});
