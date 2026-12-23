import * as Effect from "effect/Effect";

import * as McpToolAccess from "../../McpToolAccess.ts";
import { environmentAccess, underThreadLock } from "../environmentAccess.ts";
import * as AgentKeybindings from "./agentKeybindings.ts";
import { FwaiKeybindingsToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(FwaiKeybindingsToolkit, {
  fwai_keybindings: McpToolAccess.either(
    (input) => input.action === "list",
    McpToolAccess.reads(() => environmentAccess.pipe(Effect.andThen(AgentKeybindings.list()))),
    McpToolAccess.writesEnvironment((input, check) =>
      underThreadLock(
        Effect.gen(function* () {
          // The turn may have ended, or the thread's modes changed, while this waited for the lock.
          yield* check;
          yield* environmentAccess;
          return yield* AgentKeybindings.change(input);
        }),
      ),
    ),
  ),
});
