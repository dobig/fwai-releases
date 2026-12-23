import {
  AuthSessionId,
  FwaiEnvironmentToolError,
  type FwaiConnectToolInput,
  type FwaiConnectToolResult,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as EnvironmentAuth from "../../../auth/EnvironmentAuth.ts";
import * as SessionStore from "../../../auth/SessionStore.ts";
import * as CloudLink from "../../../cloud/CloudLink.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { requestOriginClient } from "../currentClient/originClient.ts";
import { FWAI_CONNECT_TOOL, FwaiConnectToolkit } from "./tools.ts";

// Linking can install the relay client and start a tunnel before the client answers.
const LINK_TIMEOUT = Duration.seconds(90);

const invalid = (message: string) =>
  new FwaiEnvironmentToolError({ code: "invalid_request", message });
const unavailable = (error: { readonly message: string }) =>
  new FwaiEnvironmentToolError({ code: "unavailable", message: error.message });

const required = <A>(value: A | undefined, name: string) =>
  value === undefined ? Effect.fail(invalid(`Give \`${name}\`.`)) : Effect.succeed(value);

const readLink = Effect.flatMap(CloudLink.CloudLink, (cloud) =>
  cloud.linkState().pipe(Effect.mapError(unavailable)),
);

const linkState: Effect.Effect<
  FwaiConnectToolResult,
  FwaiEnvironmentToolError,
  CloudLink.CloudLink
> = Effect.map(readLink, (link) => ({ link }));

/** The client the user sent the message from, which a tool never revokes; else the agent's own. */
const currentSession = Effect.map(McpInvocationContext.McpInvocationContext, (scope) =>
  AuthSessionId.make(
    scope.fwaiRun?.originClientSessionId ?? scope.client?.sessionId ?? "mcp-agent-session",
  ),
);

/** What Settings → Connections lists, with the session the user is on marked current. */
const clients: Effect.Effect<
  FwaiConnectToolResult,
  FwaiEnvironmentToolError,
  EnvironmentAuth.EnvironmentAuth | McpInvocationContext.McpInvocationContext
> = Effect.gen(function* () {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const current = yield* currentSession;
  return {
    access: yield* Effect.all({
      pairingLinks: auth.listPairingLinks(),
      clientSessions: auth.listClientSessions(current),
      connectDevices: auth.listConnectDevices(),
    }).pipe(Effect.mapError(unavailable)),
  } satisfies FwaiConnectToolResult;
});

/**
 * A disconnect through the Connect tunnel ends that tunnel before the client's answer comes back.
 * Only that lost answer, on a link that was there and is now gone, counts as done; a client that
 * answered with a failure (a relay that never confirmed, a missing permission) is reported as is.
 */
const linkInClient = Effect.fn("fwai.mcp.connect.link")(function* (
  operation: "enable" | "disconnect",
) {
  const wasLinked = (yield* readLink).linked;
  const result = yield* requestOriginClient(
    { action: "connect_link", operation },
    { surfaces: ["web", "desktop"], timeout: LINK_TIMEOUT },
  ).pipe(
    Effect.catchTags({
      FwaiClientActionError: (error) =>
        operation === "disconnect" && error.code === "no_answer" && wasLinked
          ? readLink.pipe(
              Effect.flatMap((link) => (link.linked ? Effect.fail(error) : Effect.succeed(null))),
            )
          : Effect.fail(error),
    }),
  );
  if (result !== null && result.action !== "connect_link") {
    return yield* invalid("The client answered another action.");
  }
  return yield* linkState;
});

/** The device key of the client the user is on; revoking it would cut that client off. */
const currentDeviceKey = Effect.gen(function* () {
  const sessions = yield* SessionStore.SessionStore;
  return yield* sessions
    .proofKeyThumbprintOf(yield* currentSession)
    .pipe(Effect.map(Option.getOrUndefined), Effect.mapError(unavailable));
});

const write = Effect.fn("fwai.mcp.connect.write")(function* (input: FwaiConnectToolInput) {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  switch (input.action) {
    case "enable":
    case "disconnect":
      return yield* linkInClient(input.action);
    case "set_preferences": {
      if (
        input.publishAgentActivity === undefined &&
        input.holdWebhooksWhileOffline === undefined
      ) {
        return yield* invalid("Give `publishAgentActivity` or `holdWebhooksWhileOffline`.");
      }
      const cloud = yield* CloudLink.CloudLink;
      const link = yield* readLink;
      // As Settings: the hold is sent only when it changes, since sending it calls the relay.
      return {
        link: yield* cloud
          .updatePreferences({
            publishAgentActivity: input.publishAgentActivity ?? link.publishAgentActivity,
            ...(input.holdWebhooksWhileOffline === undefined
              ? {}
              : { holdWebhooksWhileOffline: input.holdWebhooksWhileOffline }),
          })
          .pipe(Effect.mapError(unavailable)),
      } satisfies FwaiConnectToolResult;
    }
    case "create_pairing_link":
      return {
        pairing: yield* auth
          .issuePairingCredential(input.label === undefined ? {} : { label: input.label })
          .pipe(Effect.mapError(unavailable)),
      } satisfies FwaiConnectToolResult;
    case "revoke_pairing_link":
      return {
        changed: yield* auth
          .revokePairingLink(yield* required(input.pairingLinkId, "pairingLinkId"))
          .pipe(Effect.mapError(unavailable)),
      } satisfies FwaiConnectToolResult;
    case "revoke_client": {
      const target = yield* required(input.sessionId, "sessionId");
      return {
        changed: yield* auth.revokeClientSession(yield* currentSession, target).pipe(
          Effect.catchTags({
            ServerAuthForbiddenOperationError: () =>
              Effect.fail(invalid("That is the client the user is on; it signs out there.")),
          }),
          Effect.mapError((error) =>
            error._tag === "FwaiEnvironmentToolError" ? error : unavailable(error),
          ),
        ),
      } satisfies FwaiConnectToolResult;
    }
    case "approve_device":
      return {
        changed: yield* auth
          .approveConnectDevice(yield* required(input.pairingLinkId, "pairingLinkId"))
          .pipe(Effect.mapError(unavailable)),
      } satisfies FwaiConnectToolResult;
    case "revoke_device": {
      const thumbprint = yield* required(input.proofKeyThumbprint, "proofKeyThumbprint");
      if (thumbprint === (yield* currentDeviceKey)) {
        return yield* invalid("That is the device the user is on; it signs out there.");
      }
      return {
        changed: yield* auth.revokeConnectDevice(thumbprint).pipe(Effect.mapError(unavailable)),
      } satisfies FwaiConnectToolResult;
    }
    default:
      return yield* invalid(`Unknown action ${input.action}.`);
  }
});

export const layer = McpToolAccess.toLayer(FwaiConnectToolkit, {
  [FWAI_CONNECT_TOOL]: McpToolAccess.either(
    (input) => input.action === "status" || input.action === "clients",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        return input.action === "clients" ? yield* clients : yield* linkState;
      }),
    ),
    McpToolAccess.writesEnvironment((input) => write(input)),
  ),
});
