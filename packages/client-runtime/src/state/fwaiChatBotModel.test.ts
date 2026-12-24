import {
  DEFAULT_SERVER_SETTINGS,
  type ModelSelection,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import {
  fwaiChatBotModelChoice,
  fwaiChatBotPickerRows,
  fwaiChatBotPickerTab,
  fwaiPickWaitsForMessage,
} from "./fwaiChatBotModel.ts";

// dobig/fwai_code#522: a composer pick on another provider stayed a draft until a message was
// sent, so a group AI's next request still ran on the old model.
const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" };
const claude = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus-5-5" };

describe("fwaiPickWaitsForMessage", () => {
  it("saves a pick on another provider at once on a live group AI's thread", () => {
    expect(fwaiPickWaitsForMessage(claude, { modelSelection: codex, fwaiGroupBot: "live" })).toBe(
      false,
    );
  });

  it("leaves a pick on another provider for the next message on any other thread", () => {
    expect(fwaiPickWaitsForMessage(claude, { modelSelection: codex })).toBe(true);
    expect(
      fwaiPickWaitsForMessage(claude, { modelSelection: codex, fwaiGroupBot: "retired" }),
    ).toBe(true);
    expect(fwaiPickWaitsForMessage(claude, null)).toBe(true);
  });

  it("saves a pick on the same provider at once, as before", () => {
    const sol = { ...codex, model: "gpt-6-sol" };
    expect(fwaiPickWaitsForMessage(sol, { modelSelection: codex })).toBe(false);
  });
});

const provider = (
  instanceId: ProviderInstanceId,
  status: string,
  slugs: ReadonlyArray<string>,
): ServerProvider =>
  ({
    instanceId,
    enabled: true,
    status,
    availability: "available",
    models: slugs.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
  }) as never as ServerProvider;

// Review of dobig/fwai_code#774: the pickers marked, listed or opened on providers the project
// cannot run, and kept a model picked in another environment.
describe("fwaiChatBotModelChoice", () => {
  const providers = [provider(codex.instanceId, "ready", [codex.model])];

  it("keeps a pick the environment lists and can run", () => {
    const choice = fwaiChatBotModelChoice({
      settings: DEFAULT_SERVER_SETTINGS,
      providers,
      projectId: null,
      pick: codex,
    });
    expect(choice.explicit).toEqual(codex);
  });

  it("drops a model this environment does not list, on a provider it can run", () => {
    const choice = fwaiChatBotModelChoice({
      settings: DEFAULT_SERVER_SETTINGS,
      providers,
      projectId: null,
      pick: { ...codex, model: "my-custom-model" },
    });
    expect(choice.explicit).toBeNull();
    expect(choice.selection).toEqual(choice.automatic);
  });

  it("keeps a custom model this environment has", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [codex.instanceId]: { driver: "codex", config: { customModels: ["my-custom-model"] } },
      },
    } as never as ServerSettings;
    const pick = { ...codex, model: "my-custom-model" };
    expect(fwaiChatBotModelChoice({ settings, providers, projectId: null, pick }).explicit).toEqual(
      pick,
    );
  });
});

describe("fwaiChatBotPickerRows", () => {
  const runnable = { runnable: (id: ProviderInstanceId) => id === codex.instanceId };
  const row = (selection: ModelSelection, isHidden = false) => ({
    slug: selection.model,
    isHidden,
    selection,
  });
  const sol = { ...codex, model: "gpt-6-sol" };
  const rows = [row(codex), row(sol, true), row(claude)];

  it("marks nothing and lists only runnable providers when the model is on another", () => {
    const result = fwaiChatBotPickerRows(runnable, claude, rows);
    expect(result.marked).toBeNull();
    expect(result.rows.map((entry) => entry.selection)).toEqual([codex]);
  });

  it("lists a hidden model only while it is the marked one", () => {
    expect(fwaiChatBotPickerRows(runnable, codex, rows).rows.map((r) => r.selection)).toEqual([
      codex,
    ]);
    const result = fwaiChatBotPickerRows(runnable, sol, rows);
    expect(result.marked?.selection).toEqual(sol);
    expect(result.rows.map((entry) => entry.selection)).toEqual([codex, sol]);
  });

  it("marks the catalog row of a model saved under an alias", () => {
    const aliased = { ...codex, model: "astra" };
    const result = fwaiChatBotPickerRows(runnable, aliased, [
      { slug: codex.model, isHidden: false, selection: aliased },
    ]);
    expect(result.marked?.slug).toBe(codex.model);
  });
});

describe("fwaiChatBotPickerTab", () => {
  const runnable = { runnable: (id: ProviderInstanceId) => id === codex.instanceId };

  it("opens on the model's own tab while its provider is runnable", () => {
    expect(fwaiChatBotPickerTab(runnable, codex, [codex.instanceId])).toEqual({
      instanceId: codex.instanceId,
      model: codex.model,
    });
  });

  it("opens on the first runnable tab, nothing marked, when it is not", () => {
    expect(fwaiChatBotPickerTab(runnable, claude, [codex.instanceId])).toEqual({
      instanceId: codex.instanceId,
      model: "",
    });
    expect(fwaiChatBotPickerTab(runnable, claude, [])).toBeNull();
  });
});
