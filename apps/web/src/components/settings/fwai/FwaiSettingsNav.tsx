// fwai: icons and badges for fwai's entries in upstream's settings nav.
import { BotMessageSquareIcon, PuzzleIcon } from "lucide-react";
import type { ComponentType } from "react";

import { PendingShareRequestsBadge } from "../../sharing/PendingShareRequestsBadge";
import type { SettingsPath } from "../settingsSearch";
import { FWAI_SHARING_SETTINGS_PATH, type FwaiSettingsPath } from "./settingsSections";

export const FWAI_SETTINGS_SECTION_ICONS: Readonly<
  Record<FwaiSettingsPath, ComponentType<{ className?: string }>>
> = {
  "/settings/agent": BotMessageSquareIcon,
  "/settings/plugins": PuzzleIcon,
};

/** Organization share requests waiting on an owner, on the page that answers them. */
export function FwaiSettingsNavBadge({ to }: { readonly to: SettingsPath }) {
  return to === FWAI_SHARING_SETTINGS_PATH ? <PendingShareRequestsBadge /> : null;
}
