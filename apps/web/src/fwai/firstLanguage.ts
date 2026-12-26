// fwai: the language is unknown until the saved settings load (dobig/fwai_code#849). The defaults
// say "system", which is wrong for someone whose saved language is English.
import {
  ensureClientSettingsHydrated,
  getClientSettings,
  isClientSettingsHydrated,
} from "../hooks/useSettings";
import { DEFAULT_LOCALE } from "../i18n/locales";

/** English, which loads nothing, until the settings load and where they cannot be read. */
export const readLanguageSetting = (): string =>
  isClientSettingsHydrated() ? getClientSettings().language : DEFAULT_LOCALE;

/** For the first paint, which must already be in the right language. */
export const languageSettingKnown = (): Promise<void> =>
  ensureClientSettingsHydrated().catch(() => undefined);
