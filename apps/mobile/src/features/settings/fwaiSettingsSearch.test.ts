import { describe, expect, it } from "vite-plus/test";

import { filterSettingsSections } from "./settings-search";

// The Connections rows SettingsRouteScreen lists for a signed-in account.
const SECTIONS = [
  {
    title: "Connections",
    rows: [
      { id: "account", label: "fwai account" },
      { id: "SettingsEnvironments", label: "Environments" },
      { id: "SettingsNotifications", label: "Notifications" },
      { id: "SettingsAgent", label: "Personal agent" },
      { id: "SettingsSharing", label: "Sharing" },
      { id: "SettingsSecrets", label: "Secrets" },
    ],
  },
];

const found = (query: string) =>
  filterSettingsSections(SECTIONS, query).flatMap((section) => section.rows.map((row) => row.id));

describe("mobile settings search", () => {
  it.each(["vault", "passwords", "api keys", "secrets"])("finds only the vault for %s", (query) => {
    expect(found(query)).toEqual(["SettingsSecrets"]);
  });

  it.each(["shared threads", "share requests", "invite link"])(
    "finds only Sharing for %s",
    (query) => {
      expect(found(query)).toEqual(["SettingsSharing"]);
    },
  );

  it.each(["1password", "secret provider"])("finds nothing for %s", (query) => {
    expect(found(query)).toEqual([]);
  });
});
