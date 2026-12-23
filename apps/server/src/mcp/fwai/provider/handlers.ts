import {
  type FwaiProviderAuthInput,
  type FwaiProviderAuthResult,
  OrchestratorMcpFailure,
  type ProviderAuthResponse,
  type ProjectId,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import * as FwaiProviderOperations from "../../../fwai/providers/FwaiProviderOperations.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as ProviderInstanceRegistry from "../../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSignInNotices from "../../McpSignInNotices.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { requestOriginClient } from "../currentClient/originClient.ts";
import { checkSecretInput, resolveSecretInput } from "../secretInput.ts";
import { FwaiProviderToolkit } from "./tools.ts";

/** The client's answer waits for the flow's page; this leaves it room past that. */
const SIGN_IN_TIMEOUT = Duration.seconds(40);

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const callingThread = McpInvocationContext.McpInvocationContext.pipe(
  Effect.map((scope) => scope.thread?.threadId),
);

/**
 * Whose sign-in flows a call sees: the user's app that started this run, so its Settings shows
 * the same flow; a run no app started keeps its thread's own.
 */
const owner = McpInvocationContext.McpInvocationContext.pipe(
  Effect.map(
    (scope) =>
      scope.fwaiRun?.originClientSessionId ??
      FwaiProviderOperations.authOwner(scope.thread?.threadId),
  ),
);

/** The provider's sign-in, started in the user's app as its Settings would start it. */
const signIn = Effect.fn("fwai.mcp.provider.signIn")(function* (input: FwaiProviderAuthInput) {
  if (input.instanceId === undefined) return yield* invalid("This action needs `instanceId`.");
  const instance = yield* (yield* ProviderInstanceRegistry.ProviderInstanceRegistry).getInstance(
    input.instanceId,
  );
  if (instance === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "provider_unavailable",
      message: `No provider instance ${input.instanceId}.`,
    });
  }
  const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings.pipe(
    Effect.orElseSucceed(() => undefined),
  );
  const config = settings?.providerInstances[input.instanceId]?.config;
  // As Settings picks the card: only a Codex fwai manages signs its ChatGPT account in its own way.
  const managedChatGpt =
    instance.driverKind === "codex" &&
    typeof config === "object" &&
    config !== null &&
    (config as { readonly setupMode?: unknown }).setupMode === "managed";
  const result = yield* requestOriginClient(
    {
      action: "provider_sign_in",
      instanceId: input.instanceId,
      ...(managedChatGpt ? { managedChatGpt } : {}),
      ...(input.methodId === undefined ? {} : { methodId: input.methodId }),
    },
    { timeout: SIGN_IN_TIMEOUT },
  );
  if (result.action !== "provider_sign_in") {
    return yield* Effect.die("The client answered another action.");
  }
  return {
    instanceId: input.instanceId,
    flow: result.flow,
    opened: result.opened,
  } satisfies FwaiProviderAuthResult;
});

/** The Sign in card the thread shows for a gateway server; the user finishes it there. */
const gatewaySignIn = Effect.fn("fwai.mcp.provider.gatewaySignIn")(function* (
  input: FwaiProviderAuthInput,
) {
  if (input.server === undefined) return yield* invalid("This action needs `server`.");
  const gateway = yield* (yield* McpSignIn.McpSignIn).gatewayServers.pipe(
    Effect.tapError((cause) => Effect.logWarning("Could not read the gateway's servers", cause)),
    Effect.mapError(
      () =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Could not read this environment's MCP servers.",
        }),
    ),
  );
  const listed = gateway.servers.find((server) => server.name === input.server);
  if (
    !gateway.enabled ||
    listed === undefined ||
    listed.unavailable !== undefined ||
    listed.signIn === "no-sign-in"
  ) {
    return yield* invalid(
      `${input.server} is not an MCP server fwai signs in here; read \`gateway_status\` for the ones it does.`,
    );
  }
  if (listed.signIn === "signed-in") {
    return { server: input.server, completed: true } satisfies FwaiProviderAuthResult;
  }
  const threadId = yield* callingThread;
  if (threadId === undefined) {
    return yield* invalid("A gateway sign-in is shown in a thread; call it from one.");
  }
  yield* (yield* McpSignInNotices.McpSignInNotices).announce(threadId, input.server, true);
  return { server: input.server, card: true } satisfies FwaiProviderAuthResult;
});

/** `respond`'s answer as the flow takes it; it spends each `secretRef`, so the caller runs it last. */
const resolveResponse = Effect.fn("fwai.mcp.provider.resolveResponse")(function* (
  response: NonNullable<FwaiProviderAuthInput["response"]>,
  projectId: ProjectId | undefined,
) {
  if (response.type !== "credentials") return response satisfies ProviderAuthResponse;
  const values: Record<string, string> = {};
  for (const [name, value] of Object.entries(response.values)) {
    values[name] = typeof value === "string" ? value : yield* resolveSecretInput(value, projectId);
  }
  return { type: "credentials", values } satisfies ProviderAuthResponse;
});

/** Refuses a ref the caller cannot spend before the flow is touched, so no ref is lost. */
const checkResponse = (
  response: FwaiProviderAuthInput["response"],
  projectId: ProjectId | undefined,
) =>
  response?.type !== "credentials"
    ? Effect.void
    : Effect.forEach(
        Object.values(response.values),
        (value) => (typeof value === "string" ? Effect.void : checkSecretInput(value, projectId)),
        { discard: true },
      );

const handlers = {
  fwai_provider_list: McpToolAccess.reads(FwaiProviderOperations.list),
  fwai_provider_update: McpToolAccess.writesEnvironment((input, check) =>
    Effect.gen(function* () {
      const { caller } = yield* check;
      return yield* FwaiProviderOperations.update(input, caller?.projectId);
    }),
  ),
  fwai_provider_install: McpToolAccess.either(
    (input) => input.action === "status",
    McpToolAccess.reads(FwaiProviderOperations.install),
    McpToolAccess.writesEnvironment((input) => FwaiProviderOperations.install(input)),
  ),
  fwai_provider_auth: McpToolAccess.either(
    (input) => input.action === "status" || input.action === "gateway_status",
    McpToolAccess.reads((input) =>
      Effect.flatMap(owner, (id) => FwaiProviderOperations.auth(input, id)),
    ),
    McpToolAccess.writesEnvironment((input, check) =>
      Effect.gen(function* () {
        if (input.action === "sign_in") return yield* signIn(input);
        if (input.action === "gateway_sign_in") return yield* gatewaySignIn(input);
        const { caller } = yield* check;
        yield* checkResponse(input.response, caller?.projectId);
        return yield* FwaiProviderOperations.auth(
          input,
          yield* owner,
          input.response === undefined
            ? undefined
            : resolveResponse(input.response, caller?.projectId),
        );
      }),
    ),
  ),
  fwai_provider_feedback: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const threadId = input.threadId ?? (yield* callingThread);
        if (threadId === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "target_required",
            message: "Name the thread whose session to send.",
          });
        }
        return yield* FwaiProviderOperations.uploadFeedback(threadId, input.reason);
      }),
  ),
} satisfies McpToolAccess.Handlers<typeof FwaiProviderToolkit.tools>;

export const layer = McpToolAccess.toLayer(FwaiProviderToolkit, handlers);
