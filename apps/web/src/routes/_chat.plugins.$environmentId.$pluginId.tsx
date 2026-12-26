import type { EnvironmentId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";

import { FwaiPluginPage } from "../fwai/plugins/FwaiPluginPage";

export const Route = createFileRoute("/_chat/plugins/$environmentId/$pluginId")({
  component: PluginRoute,
});

function PluginRoute() {
  const { environmentId, pluginId } = Route.useParams();
  return <FwaiPluginPage environmentId={environmentId as EnvironmentId} pluginId={pluginId} />;
}
