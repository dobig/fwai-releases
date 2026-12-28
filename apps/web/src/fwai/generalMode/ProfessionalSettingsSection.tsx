// fwai: a settings section only professional mode shows.
import type { ComponentProps } from "react";

import { SettingsSection } from "../../components/settings/settingsLayout";
import { useProfessionalMode } from "./professionalMode";

export function ProfessionalSettingsSection(props: ComponentProps<typeof SettingsSection>) {
  return useProfessionalMode() ? <SettingsSection {...props} /> : null;
}
