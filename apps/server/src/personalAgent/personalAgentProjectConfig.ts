import type { ServerConfig } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { PersonalAgentService } from "./PersonalAgentService.ts";

type Fields = Pick<ServerConfig, "fwaiPersonalAgentProjectId">;

/**
 * Names the agent's project to clients, so they keep chats out of its folder even when its thread
 * is gone. One made later in the session is known by its thread until the next config.
 */
export const personalAgentProjectFields: Effect.Effect<Fields> = Effect.serviceOption(
  PersonalAgentService,
).pipe(
  Effect.flatMap(
    Option.match({
      onNone: () => Effect.succeed<Fields>({}),
      onSome: (service) =>
        Effect.map(service.getState, ({ projectId }): Fields =>
          projectId === null ? {} : { fwaiPersonalAgentProjectId: projectId },
        ),
    }),
  ),
);
