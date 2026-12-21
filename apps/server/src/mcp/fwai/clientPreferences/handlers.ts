import {
  FWAI_CLIENT_PREFERENCE_BLOCKS,
  type FwaiClientPreferenceEntry,
  type FwaiClientPreferencesError,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as FwaiClientPreferences from "../../../fwai/clientPreferences/FwaiClientPreferences.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { ClientPreferencesToolkit } from "./tools.ts";

const refused = (error: FwaiClientPreferencesError) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });

const handlers = {
  fwai_client_preferences_read: McpToolAccess.reads((filter) =>
    Effect.gen(function* () {
      const preferences = yield* FwaiClientPreferences.FwaiClientPreferences;
      return yield* preferences.read(filter).pipe(Effect.mapError(unavailable));
    }),
  ),
  fwai_client_preferences_update: McpToolAccess.writesEnvironment((input, check) =>
    Effect.gen(function* () {
      const blocks = FWAI_CLIENT_PREFERENCE_BLOCKS.filter(
        (block) => Object.keys(input[block] ?? {}).length > 0,
      );
      if (blocks.length === 0) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Give at least one key in clientSettings, webPreferences or mobilePreferences.",
        });
      }
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const preferences = yield* FwaiClientPreferences.FwaiClientPreferences;
      const update = Effect.gen(function* () {
        // The turn may have ended, or the thread's modes changed, while this waited for the lock.
        yield* check;
        const saved = yield* preferences.push(input).pipe(
          Effect.catchTags({
            FwaiClientPreferencesError: (error) => Effect.fail(refused(error)),
            ServerSettingsError: () => Effect.fail(unavailable()),
          }),
        );
        const pushed: Partial<Record<string, Record<string, FwaiClientPreferenceEntry>>> = {};
        for (const block of blocks) {
          pushed[block] = Object.fromEntries(
            Object.keys(input[block] ?? {}).flatMap((key) => {
              const entry = saved[block][key];
              return entry === undefined ? [] : [[key, entry]];
            }),
          );
        }
        const connectedClients = (yield* preferences.reported).length;
        return { pushed, connectedClients };
      });
      return yield* scope.thread === undefined
        ? update
        : executor.withLock(scope.thread.threadId, update);
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof ClientPreferencesToolkit.tools>;

export const layer = McpToolAccess.toLayer(ClientPreferencesToolkit, handlers);
