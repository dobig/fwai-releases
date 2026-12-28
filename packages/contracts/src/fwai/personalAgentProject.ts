import { Schema } from "effect";

import { ProjectId } from "../baseSchemas.ts";

/** What the personal agent is called, and what its window and project are titled. Never translated. */
export const FWAI_BOT_NAME = "fwai Bot";

/** What servers before the name called both; a title a user chose is anything else. */
export const FWAI_BOT_OLD_TITLE = "Personal agent";

/**
 * The project the server made for the personal agent, on or off; its folder holds the agent's
 * private memory. Spread into upstream's `ServerConfig`; absent before there is one.
 */
export const FwaiPersonalAgentProjectFields = {
  fwaiPersonalAgentProjectId: Schema.optionalKey(ProjectId),
} as const;
