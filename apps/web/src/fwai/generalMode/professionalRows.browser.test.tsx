import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { SidebarRowLayoutRow } from "../../components/settings/SidebarRowLayoutRow";
import { ThreadDetailsItemsRow } from "../../components/settings/ThreadDetailsItemsRow";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "../../hooks/useSettings";

it.each([true, false])(
  "shows the thread row and thread details settings in professional mode only (%s)",
  async (fwaiProfessionalMode) => {
    using _settings = { [Symbol.dispose]: __resetClientSettingsPersistenceForTests };
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, fwaiProfessionalMode });
    await using screen = await render(
      <>
        <ThreadDetailsItemsRow />
        <SidebarRowLayoutRow />
      </>,
    );
    const rows = ["Thread details", "Sidebar thread rows"].filter(
      (title) => screen.getByText(title, { exact: true }).elements().length > 0,
    );
    expect(rows).toHaveLength(fwaiProfessionalMode ? 2 : 0);
  },
);
