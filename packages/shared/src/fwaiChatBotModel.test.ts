import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { chatBotModelRefusal } from "./fwaiChatBotModel.ts";

const projectId = ProjectId.make("project-1");
const claude = ProviderInstanceId.make("claudeAgent");
const ready = {
  instanceId: claude,
  enabled: true,
  status: "ready",
  availability: "available",
  models: [],
} as never as ServerProvider;

describe("chatBotModelRefusal", () => {
  it("takes a provider enabled and ready here", () => {
    expect(chatBotModelRefusal(DEFAULT_SERVER_SETTINGS, projectId, [ready], claude)).toBeNull();
  });

  it("refuses a provider the project turned off, though the environment has it on", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [claude]: { enabled: false } } },
      },
    } as never as ServerSettings;
    expect(chatBotModelRefusal(settings, projectId, [ready], claude)).toBe(
      "model_provider_disabled",
    );
    expect(chatBotModelRefusal(settings, null, [ready], claude)).toBeNull();
  });
});
