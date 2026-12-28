import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import {
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
} from "../settings.ts";

it("keeps settings saved before the modes in professional mode, and new users in general mode", () => {
  const decode = Schema.decodeSync(ClientSettingsSchema);
  expect(decode({ wordWrap: false }).fwaiProfessionalMode).toBe(true);
  expect(decode({ fwaiProfessionalMode: false }).fwaiProfessionalMode).toBe(false);
  expect(DEFAULT_CLIENT_SETTINGS.fwaiProfessionalMode).toBe(false);
  expect(DEFAULT_UNIFIED_SETTINGS.fwaiProfessionalMode).toBe(false);
});

it("starts new users in the system language, and reads settings without one as English", () => {
  const decode = Schema.decodeSync(ClientSettingsSchema);
  expect(decode({ wordWrap: false }).language).toBe("en");
  expect(decode({ language: "de" }).language).toBe("de");
  expect(DEFAULT_CLIENT_SETTINGS.language).toBe("system");
  expect(DEFAULT_UNIFIED_SETTINGS.language).toBe("system");
});

it("renders math for new users and after restore defaults, and leaves saved settings as they are", () => {
  const decode = Schema.decodeSync(ClientSettingsSchema);
  expect(decode({ wordWrap: false }).mathRenderingEnabled).toBe(false);
  expect(decode({ mathRenderingEnabled: false }).mathRenderingEnabled).toBe(false);
  expect(DEFAULT_CLIENT_SETTINGS.mathRenderingEnabled).toBe(true);
  expect(DEFAULT_UNIFIED_SETTINGS.mathRenderingEnabled).toBe(true);
});
