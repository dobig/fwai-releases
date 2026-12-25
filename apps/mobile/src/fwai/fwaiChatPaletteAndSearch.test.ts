import { getGT } from "gt-react-native";
import { describe, expect, it, vi } from "vite-plus/test";

import { filterSettingsSections } from "../features/settings/settings-search";
import { fwaiChatPaletteItems } from "./fwaiChatPaletteItems";

describe("mobile chat palette and settings search (R171)", () => {
  it("offers Add contact while messages are on, opening the add sheet", async () => {
    const gt = await getGT();
    const navigate = vi.fn();
    const items = fwaiChatPaletteItems({ gt, chatEnabled: true, selectTab: vi.fn(), navigate });
    const add = items.find((item) => item.key === "addContact");
    expect(add?.title).toBe("Add contact");
    add!.run();
    expect(navigate).toHaveBeenCalledWith("ChatAddContact");
    expect(fwaiChatPaletteItems({ gt, chatEnabled: false, selectTab: vi.fn(), navigate })).toEqual(
      [],
    );
  });

  it.each(["find me by email", "username", "discoverable"])("finds General for %s", (query) => {
    const sections = [
      { title: "Settings", rows: [{ id: "SettingsOrganization", label: "General" }] },
    ];
    const found = filterSettingsSections(sections, query).flatMap((section) =>
      section.rows.map((row) => row.id),
    );
    expect(found).toEqual(["SettingsOrganization"]);
  });
});
