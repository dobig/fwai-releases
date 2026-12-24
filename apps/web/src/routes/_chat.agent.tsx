import { createFileRoute } from "@tanstack/react-router";

import { FwaiAgentRoute } from "../fwai/agentTab/FwaiAgentPage";

export const Route = createFileRoute("/_chat/agent")({
  component: FwaiAgentRoute,
});
