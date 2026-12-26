import { Schema } from "effect";

import { ProjectId } from "../baseSchemas.ts";

/**
 * The project the server made for the personal agent, on or off; its folder holds the agent's
 * private memory. Spread into upstream's `ServerConfig`; absent before there is one.
 */
export const FwaiPersonalAgentProjectFields = {
  fwaiPersonalAgentProjectId: Schema.optionalKey(ProjectId),
} as const;
