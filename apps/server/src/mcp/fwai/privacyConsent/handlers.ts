import {
  type FwaiClientAction,
  type FwaiClientPreferencesError,
  type FwaiPrivacyConsentInput,
  OrchestratorMcpFailure,
  type ServerSettingsError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as FwaiPrivacyConsent from "../../../fwai/privacyConsent/FwaiPrivacyConsent.ts";
import { requestOriginClient } from "../currentClient/originClient.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { PrivacyConsentToolkit } from "./tools.ts";

const toFailure = <A, R>(
  effect: Effect.Effect<A, FwaiClientPreferencesError | ServerSettingsError, R>,
) =>
  effect.pipe(
    Effect.catchTags({
      FwaiClientPreferencesError: (error) =>
        Effect.fail(
          new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
        ),
      ServerSettingsError: () => Effect.fail(unavailable()),
    }),
  );

/** Applies `input` (nothing to only read) in the client this message came from. */
const inCurrentClient = (
  input: Omit<Extract<FwaiClientAction, { action: "client_preferences" }>, "action">,
) =>
  requestOriginClient(
    { action: "client_preferences", ...input },
    // The Live Activities switch is the phone's own; another client answers wrong_client.
    input.mobilePreferences?.liveActivitiesEnabled === undefined
      ? undefined
      : { surfaces: ["mobile"] },
  ).pipe(
    Effect.flatMap((result) =>
      result.action === "client_preferences"
        ? Effect.succeed({
            current: {
              name: result.report.name,
              kind: result.report.kind,
              values: FwaiPrivacyConsent.privacyValuesOf(result.report),
            },
            rejected: FwaiPrivacyConsent.privacyRejected(result.rejected),
          })
        : Effect.die("The client answered another action."),
    ),
  );

const read = McpToolAccess.reads(({ target }: FwaiPrivacyConsentInput) =>
  Effect.gen(function* () {
    if (target === "all") {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* FwaiPrivacyConsent.FwaiPrivacyConsent;
      return yield* toFailure(service.read(scope.fwaiRun?.originClientSessionId));
    }
    const { current } = yield* inCurrentClient({});
    return { current };
  }),
);

const set = McpToolAccess.writesEnvironment(({ values, target }: FwaiPrivacyConsentInput, check) =>
  Effect.gen(function* () {
    if (target !== "all") {
      const input = yield* toFailure(FwaiPrivacyConsent.privacyPreferenceInput(values ?? {}));
      // Not under the thread's lock: the client may take a while, and nothing here is the thread's.
      yield* check;
      return yield* inCurrentClient(input);
    }
    if (values?.mobileLiveActivities !== undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          "Live Activities change only on the phone itself, as its switch does: use target current from the phone.",
      });
    }
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const service = yield* FwaiPrivacyConsent.FwaiPrivacyConsent;
    const apply = Effect.gen(function* () {
      // The turn may have ended, or the thread's modes changed, while this waited for the lock.
      yield* check;
      return yield* toFailure(service.set(values ?? {}));
    });
    return yield* scope.thread === undefined
      ? apply
      : executor.withLock(scope.thread.threadId, apply);
  }),
);

export const layer = McpToolAccess.toLayer(PrivacyConsentToolkit, {
  fwai_privacy_consent: McpToolAccess.either((input) => input.action === "read", read, set),
});
