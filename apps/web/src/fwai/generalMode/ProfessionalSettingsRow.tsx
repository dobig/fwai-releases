// fwai: a settings row only professional mode shows.
import type { ComponentProps } from "react";

import { SettingsRow } from "../../components/settings/settingsLayout";
import { useProfessionalMode } from "./professionalMode";

export function ProfessionalSettingsRow(props: ComponentProps<typeof SettingsRow>) {
  return useProfessionalMode() ? <SettingsRow {...props} /> : null;
}
