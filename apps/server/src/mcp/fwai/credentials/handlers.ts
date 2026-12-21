import {
  type FwaiCredentialsToolInput,
  FwaiSpeechProvider,
  IssueTrackerKind,
  type OrchestratorMcpFailure,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as FwaiCredentials from "../../../fwai/credentials/FwaiCredentials.ts";
import * as IssueTrackerConnections from "../../../issue/IssueTrackerConnections.ts";
import * as SourceControlSignIn from "../../../sourceControl/SourceControlSignIn.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { type Caller, DEFAULT_WAIT_TIMEOUT_MS } from "../../threadAccess.ts";
import { checkSecretInput, failed, invalid, resolveSecretInput } from "../secretInput.ts";
import { CredentialsToolkit } from "./tools.ts";

const credentialsFailure = (error: FwaiCredentials.FwaiCredentialsError) =>
  error.reason === "invalid" ? invalid(error.message) : failed(error.message);

const decodeOr = <S extends Schema.Top & { readonly DecodingServices: never }>(
  schema: S,
  message: string,
) => {
  const decode = Schema.decodeUnknownEffect(schema);
  return (value: unknown) => decode(value).pipe(Effect.mapError(() => invalid(message)));
};

const sourceControlKind = decodeOr(
  SourceControlProviderKind,
  "`provider` is a source control kind from `read`, such as github.",
);
const speechProvider = decodeOr(
  FwaiSpeechProvider,
  "`provider` is one of openai, xai, openrouter or elevenlabs.",
);
const trackerKind = decodeOr(IssueTrackerKind, "`provider` is an issue tracker from `read`.");

const require = <A>(value: A | undefined, message: string) =>
  value === undefined ? Effect.fail(invalid(message)) : Effect.succeed(value);

const ok = { ok: true as const };

const write = Effect.fn("FwaiCredentialsTool.write")(function* <R>(
  input: FwaiCredentialsToolInput,
  check: Effect.Effect<Caller, OrchestratorMcpFailure, R>,
) {
  const projectId = (yield* check).caller?.projectId;
  yield* checkSecretInput(input.secret, projectId);
  // Spent by the service only once its checks pass.
  const given =
    input.secret === undefined || input.secret === null
      ? input.secret
      : resolveSecretInput(input.secret, projectId).pipe(
          Effect.mapError(
            (error) =>
              new FwaiCredentials.FwaiCredentialsError({
                reason: "invalid",
                detail: error.message,
              }),
          ),
        );
  const secret = (remove: string) =>
    given === undefined
      ? Effect.fail(
          invalid(`\`${input.action}\` needs \`secret\`, or \`secret: null\` to ${remove}.`),
        )
      : Effect.succeed(given);
  const host = () => require(input.host, `\`${input.action}\` needs \`host\`, such as github.com.`);
  const signIn = Effect.gen(function* () {
    return { provider: yield* sourceControlKind(input.provider), host: yield* host() };
  });
  const signInFailure = (error: { readonly message: string }) => invalid(error.message);
  const credentials = <A, R2>(effect: Effect.Effect<A, FwaiCredentials.FwaiCredentialsError, R2>) =>
    effect.pipe(Effect.mapError(credentialsFailure));
  switch (input.action) {
    case "source_control_token": {
      const kind = yield* sourceControlKind(input.provider);
      const token = yield* secret("remove it");
      yield* credentials(
        FwaiCredentials.setSourceControlToken({ kind, host: yield* host(), token }),
      );
      return ok;
    }
    case "source_control_sign_in_start": {
      const service = yield* SourceControlSignIn.SourceControlSignIn;
      const prompt = yield* service.start(yield* signIn).pipe(Effect.mapError(signInFailure));
      return { signIn: prompt };
    }
    case "source_control_sign_in_wait": {
      const service = yield* SourceControlSignIn.SourceControlSignIn;
      // One MCP call may not stay open for the whole device-code lifetime; the sign-in goes on.
      const result = yield* service
        .wait(yield* signIn)
        .pipe(
          Effect.mapError(signInFailure),
          Effect.timeoutOption(Duration.millis(DEFAULT_WAIT_TIMEOUT_MS)),
        );
      return Option.isSome(result)
        ? { signedIn: result.value.account }
        : { waiting: true as const };
    }
    case "source_control_sign_in_cancel": {
      const service = yield* SourceControlSignIn.SourceControlSignIn;
      yield* service.cancel(yield* signIn).pipe(Effect.mapError(signInFailure));
      return ok;
    }
    case "source_control_sign_out": {
      const target = yield* signIn;
      yield* credentials(FwaiCredentials.signOut({ kind: target.provider, host: target.host }));
      return ok;
    }
    case "source_control_account": {
      const kind = yield* sourceControlKind(input.provider);
      yield* credentials(
        FwaiCredentials.setHostAccount({
          kind,
          host: yield* host(),
          account: input.account,
          enabled: input.enabled,
        }),
      );
      return ok;
    }
    case "source_control_setting": {
      const kind = yield* sourceControlKind(input.provider);
      const field = yield* require(input.field, "`source_control_setting` needs `field`.");
      yield* credentials(
        FwaiCredentials.setHostSetting({ kind, field, value: input.value, secret: given }),
      );
      return ok;
    }
    case "speech_key": {
      const provider = yield* speechProvider(input.provider);
      const key = yield* secret("remove it");
      yield* credentials(FwaiCredentials.setSpeechKey({ provider, key }));
      return ok;
    }
    case "text_generator": {
      const id = yield* require(input.id, "`text_generator` needs its `id`.");
      const fields =
        yield* require(input.textGenerator, "`text_generator` needs `textGenerator`, or `textGenerator: null` to remove it.");
      yield* credentials(
        FwaiCredentials.setTextGenerator({ id, fields, apiKey: given ?? undefined }),
      );
      return ok;
    }
    case "usage_limit_source": {
      const id = yield* require(input.id, "`usage_limit_source` needs its `id`.");
      const fields =
        yield* require(input.usageLimitSource, "`usage_limit_source` needs `usageLimitSource`, or `usageLimitSource: null` to remove it.");
      yield* credentials(
        FwaiCredentials.setUsageLimitSource({ id, fields, managementKey: given ?? undefined }),
      );
      return ok;
    }
    case "issue_tracker_connect": {
      const tracker = yield* trackerKind(input.provider);
      const token = yield* secret("disconnect it");
      const connection = yield* credentials(
        FwaiCredentials.connectIssueTracker({
          tracker,
          accountId: input.accountId,
          addAccount: input.addAccount,
          fields: input.fields,
          token,
        }),
      );
      return { issueTracker: connection };
    }
    case "issue_tracker_bind": {
      const projectId = yield* require(input.projectId, "`issue_tracker_bind` needs `projectId`.");
      const binding =
        yield* require(input.binding, "`issue_tracker_bind` needs `binding`, or `binding: null` to unbind.");
      const trackers = yield* IssueTrackerConnections.IssueTrackerConnections;
      const accountId = input.accountId === undefined ? {} : { accountId: input.accountId };
      yield* trackers
        .bindProject({
          projectId,
          binding:
            binding === null
              ? null
              : {
                  tracker: yield* trackerKind(input.provider),
                  ...accountId,
                  scope: binding.scope,
                  ...(binding.additionalScopes === undefined
                    ? {}
                    : { additionalScopes: binding.additionalScopes }),
                },
          ...(binding === null ? accountId : {}),
        })
        .pipe(Effect.mapError((error) => invalid(error.detail)));
      return ok;
    }
    default:
      return yield* invalid(`Unknown action \`${input.action}\`.`);
  }
});

export const layer = McpToolAccess.toLayer(CredentialsToolkit, {
  // Every action reads or changes the environment's credentials, never only this thread's.
  fwai_credentials: McpToolAccess.either(
    (input) => input.action === "read",
    McpToolAccess.reads(() => FwaiCredentials.view().pipe(Effect.mapError(credentialsFailure))),
    McpToolAccess.writesEnvironment(write),
  ),
});
