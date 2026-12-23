import {
  FWAI_CLIENT_PREFERENCE_BLOCKS,
  type FwaiClientAction,
  type FwaiClientPreferenceEntry,
  type FwaiClientPreferencesError,
  fwaiClientPreferenceProblem,
  type FwaiClientPreferencesUpdateInput,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as FwaiClientPreferences from "../../../fwai/clientPreferences/FwaiClientPreferences.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { requestOriginClient } from "../currentClient/originClient.ts";
import { ClientPreferencesToolkit } from "./tools.ts";

const LIVE_ACTIVITIES = "liveActivitiesEnabled";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const refused = (error: FwaiClientPreferencesError) => invalid(error.message);

/** Why `input`'s values cannot be set, as a push would refuse them; null when they can. */
const problemOf = (input: Omit<FwaiClientPreferencesUpdateInput, "target">) => {
  const problems = FWAI_CLIENT_PREFERENCE_BLOCKS.flatMap((block) =>
    Object.entries(input[block] ?? {}).flatMap(([key, value]) => {
      const problem = fwaiClientPreferenceProblem(block, key, value);
      return problem === null ? [] : [problem];
    }),
  );
  return problems.length === 0 ? null : problems.join(" ");
};

/** Applies `input` (nothing to only read) in the client this message came from. */
const inCurrentClient = (
  input: Omit<Extract<FwaiClientAction, { action: "client_preferences" }>, "action">,
) =>
  requestOriginClient(
    { action: "client_preferences", ...input },
    // The Live Activities switch is the phone's own; another client answers wrong_client.
    input.mobilePreferences?.[LIVE_ACTIVITIES] === undefined ? undefined : { surfaces: ["mobile"] },
  ).pipe(
    Effect.flatMap((result) =>
      result.action === "client_preferences"
        ? Effect.succeed({ current: result.report, rejected: result.rejected })
        : Effect.die("The client answered another action."),
    ),
  );

const handlers = {
  fwai_client_preferences_read: McpToolAccess.reads(({ target, ...filter }) =>
    Effect.gen(function* () {
      const preferences = yield* FwaiClientPreferences.FwaiClientPreferences;
      if (target === "all") {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        return yield* preferences
          .read(filter, scope.fwaiRun?.originClientSessionId)
          .pipe(Effect.mapError(unavailable));
      }
      const { current } = yield* inCurrentClient({});
      return {
        ...FwaiClientPreferences.fwaiClientPreferenceFields(filter),
        current: FwaiClientPreferences.fwaiClientPreferencesCut(current, filter),
      };
    }),
  ),
  fwai_client_preferences_update: McpToolAccess.writesEnvironment((input, check) =>
    Effect.gen(function* () {
      const { target, ...values } = input;
      const blocks = FWAI_CLIENT_PREFERENCE_BLOCKS.filter(
        (block) => Object.keys(values[block] ?? {}).length > 0,
      );
      if (blocks.length === 0) {
        return yield* invalid(
          "Give at least one key in clientSettings, webPreferences or mobilePreferences.",
        );
      }
      const problem = problemOf(values);
      if (problem !== null) return yield* invalid(problem);
      if (target !== "all") {
        // Not under the thread's lock: the client may take a while, and nothing here is the thread's.
        yield* check;
        return yield* inCurrentClient(values);
      }
      if (values.mobilePreferences?.[LIVE_ACTIVITIES] !== undefined) {
        return yield* invalid(
          "Live Activities change only on the phone itself, as its switch does: use target current from the phone.",
        );
      }
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const preferences = yield* FwaiClientPreferences.FwaiClientPreferences;
      const update = Effect.gen(function* () {
        // The turn may have ended, or the thread's modes changed, while this waited for the lock.
        yield* check;
        const saved = yield* preferences.push(values).pipe(
          Effect.catchTags({
            FwaiClientPreferencesError: (error) => Effect.fail(refused(error)),
            ServerSettingsError: () => Effect.fail(unavailable()),
          }),
        );
        const pushed: Partial<Record<string, Record<string, FwaiClientPreferenceEntry>>> = {};
        for (const block of blocks) {
          pushed[block] = Object.fromEntries(
            Object.keys(values[block] ?? {}).flatMap((key) => {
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
