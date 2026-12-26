// fwai: tests start in professional mode and in English, the interface upstream's tests describe. A
// test of general mode sets `fwaiProfessionalMode: false` itself.
import { DEFAULT_CLIENT_SETTINGS, DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";

for (const defaults of [DEFAULT_CLIENT_SETTINGS, DEFAULT_UNIFIED_SETTINGS]) {
  Object.assign(defaults, { fwaiProfessionalMode: true, language: "en" });
}
