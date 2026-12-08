import { describe, expect, it } from "vite-plus/test";

import {
  filterAvailableSettingsSearchItems,
  searchSettings,
} from "../../components/settings/settingsSearch";

describe("web settings search for messages (R171)", () => {
  const available = filterAvailableSettingsSearchItems({
    localEnvironmentDisabled: false,
    hasCloudPublicConfig: true,
    hasEnvironment: true,
    hasProviderSettingsEnvironment: true,
    canManageLocalBackend: true,
    isWslSettingsRowVisible: true,
    hasThreadAutoSettlement: true,
    managedTunnelActive: true,
    hasPeerLinkHost: true,
    hasFastWorktreeCheckoutEnvironment: true,
    hasAgentFeedbackEnvironment: true,
    hasTextGeneratorsEnvironment: true,
    hasPrimaryEnvironment: true,
    hasSecretProvidersEnvironment: false,
  });
  it.each(["discoverable", "find me by email", "username"])(
    "finds the messages settings for %s",
    (query) => {
      expect(searchSettings(query, available).map((item) => item.id)).toContain(
        "messages-and-group-chats",
      );
    },
  );
});
