import { mSource } from "gt-react";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  generalModeSettingsItems,
  generalModeSettingsNav,
} from "../../../fwai/generalMode/generalModeSettings";
import {
  filterAvailableSettingsSearchItems,
  movedSettingsPath,
  searchSettings,
  settingsNavGroups,
  SETTINGS_NAV_LABELS,
  SETTINGS_SEARCH_ITEMS,
  type SettingsSearchItem,
} from "../settingsSearch";

// Desktop, where About would offer the update track.
vi.mock("~/env", () => ({ isElectron: true }));

const everything = {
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
};

const label = (path: keyof typeof SETTINGS_NAV_LABELS) => mSource(SETTINGS_NAV_LABELS[path]);

describe("settings nav", () => {
  it.each([false, true])(
    "lists the vault and one sharing page (secret providers %s)",
    (hasSecretProviders) => {
      const paths = settingsNavGroups(hasSecretProviders, false).flatMap((group) => group.paths);
      expect(new Set(paths).size).toBe(paths.length);
      expect(paths.filter((path) => path === "/settings/secrets")).toHaveLength(1);
      expect(paths).not.toContain("/settings/sharing");
      expect(paths.filter((path) => /sharing/i.test(label(path)))).toEqual(["/settings/access"]);
      expect(paths.slice(paths.indexOf("/settings/access"))).toEqual([
        "/settings/access",
        "/settings/agent",
        "/settings/plugins",
        "/settings/secrets",
        "/settings/maintenance",
        "/settings/labs",
        "/settings/about",
        "/settings/archived",
      ]);
    },
  );

  it("labels the vault Secrets", () => {
    expect(label("/settings/secrets")).toBe("Secrets");
  });
});

describe("settings search", () => {
  const available = filterAvailableSettingsSearchItems(everything);
  const ids = (query: string) => searchSettings(query, available).map((item) => item.id);

  it("finds fwai's sharing rows on Sharing & access and the vault on Secrets", () => {
    const items: ReadonlyArray<SettingsSearchItem> = SETTINGS_SEARCH_ITEMS;
    const byId = (id: string) => items.find((item) => item.id === id)?.to;
    expect(byId("shared-by-me")).toBe("/settings/access");
    expect(byId("org-share-requests")).toBe("/settings/access");
    expect(byId("secrets")).toBe("/settings/secrets");
    expect(items.some((item) => (item.to as string) === "/settings/sharing")).toBe(false);
    expect(ids("shared by me")).toContain("shared-by-me");
    expect(ids("vault")).toContain("secrets");
  });

  it("offers no secret provider rows", () => {
    expect(ids("1password")).toEqual([]);
    expect(ids("secret providers")).toEqual([]);
  });

  it("offers no update track", () => {
    expect(ids("update track")).not.toContain("update-track");
    expect(ids("nightly")).not.toContain("update-track");
  });
});

describe("general mode", () => {
  it("lists only its own pages, and search offers rows of no other", () => {
    const paths = generalModeSettingsNav(settingsNavGroups(true, true)).flatMap(
      (group) => group.paths,
    );
    expect(paths).toEqual([
      "/settings/general",
      "/settings/appearance",
      "/settings/voice",
      "/settings/agent",
      "/settings/providers",
      "/settings/scheduled-tasks",
      "/settings/connections",
      "/settings/access",
      "/settings/secrets",
      "/settings/about",
      "/settings/archived",
    ]);
    const items = generalModeSettingsItems(filterAvailableSettingsSearchItems(everything));
    expect(items.filter((item) => !paths.includes(item.to))).toEqual([]);
    const rows: ReadonlyArray<string> = items.map((item) => item.id);
    for (const hidden of [
      "project-grouping",
      "terminal-close-confirmation",
      "agent-requests",
      "sidebar-row-layout",
      "thread-details-items",
    ])
      expect(rows).not.toContain(hidden);
    // These still change something there: a setup terminal, the computer under a chat's composer,
    // a pull request link's preview and the usage limits over the composer.
    for (const kept of [
      "terminal-font",
      "composer-context",
      "pull-request-routing",
      "usage-limits-show-used",
    ])
      expect(rows).toContain(kept);
    expect(rows).toContain("agent-blocked");
    expect(rows).toContain("agent-cost");
    expect(searchSettings("ai accounts", items).map((item) => item.id)).toContain("providers");
  });
});

describe("old sharing links", () => {
  it("open Sharing & access on the same section", () => {
    expect(movedSettingsPath("/settings/sharing", "")).toBe("/settings/access");
    expect(movedSettingsPath("/settings/sharing", "org-share-requests")).toBe("/settings/access");
    expect(movedSettingsPath("/settings/access", "")).toBeNull();
  });
});
