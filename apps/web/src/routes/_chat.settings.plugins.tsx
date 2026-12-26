import type { EnvironmentId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";

import { FwaiPluginsSettingsPanel } from "../fwai/plugins/FwaiPluginsSettingsPanel";

function SettingsPluginsRoute() {
  const { environment } = Route.useSearch();
  return <FwaiPluginsSettingsPanel requestedEnvironmentId={environment ?? null} />;
}

export const Route = createFileRoute("/_chat/settings/plugins")({
  // `environment`, not `environmentId`: the settings layout reads that one as its scope.
  validateSearch: (raw: Record<string, unknown>): { readonly environment?: EnvironmentId } =>
    typeof raw.environment === "string" && raw.environment !== ""
      ? { environment: raw.environment as EnvironmentId }
      : {},
  component: SettingsPluginsRoute,
});
