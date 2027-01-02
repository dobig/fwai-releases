// fwai: messages and group chats. ManagedRelayClient exposes one generic `chatCall` that
// signs a request to the relay's `fwaiChat` group; each chat endpoint is a `FwaiChatRequest` here.
import type {
  RelayChatBotUpdateRequest,
  ChatBotGroupCap,
  RelayChatAttachmentLinksResponse,
  RelayChatAttachmentUploadResponse,
  ChatMention,
  ChatPreferences,
  RelayChatBlocksResponse,
  RelayChatContactsResponse,
  RelayChatConversationResponse,
  RelayChatConversationsResponse,
  RelayChatGroupLinksResponse,
  RelayChatInvitationPreview,
  RelayChatInvitationsResponse,
  RelayChatInviteAcceptResponse,
  RelayChatInviteContactsResponse,
  RelayChatInviteCreated,
  RelayChatInvitePreview,
  RelayChatMessageResponse,
  RelayChatMessagesResponse,
  RelayChatPreferencesUpdate,
  RelayChatReadResponse,
  RelayChatDeliveredRequest,
  RelayChatDeliveredResponse,
  RelayChatSendResponse,
  RelayChatInviteUnavailableError,
  RelayChatNotFoundError,
  RelayChatRateLimitedError,
  RelayChatRefusedError,
  RelayChatBotNotFoundError,
  RelayChatBotRefusedError,
  RelayChatBotsResponse,
  RelayChatBotPermissionDecisionRequest,
  RelayChatBotPermissionRequestsResponse,
  RelayChatAddContactResponse,
  RelayChatContactRequestAcceptResponse,
  RelayChatContactRequestsResponse,
} from "@t3tools/contracts";
import type {
  FeatureGuideSeen,
  FwaiRelayApi,
  RelayClientSyncClosedError,
  RelayClientSyncConflictError,
  RelayClientSyncRequest,
  RelayClientSyncResponse,
  RelayFeatureGuidesResponse,
} from "@t3tools/contracts/fwai/relayApi";
import {
  RelayEnvironmentConnectScope,
  type RelayDpopAccessTokenScope,
} from "@t3tools/contracts/relay";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { msg } from "gt-i18n";
import type * as HttpApiClient from "effect/http-api/HttpApiClient";
import type * as HttpMethod from "effect/http/HttpMethod";

import type {
  ManagedRelayAuthorization,
  ManagedRelayClientError,
  ManagedRelayRequestTimeoutError,
} from "./managedRelay.ts";

type FwaiRelayClient = HttpApiClient.ForApi<typeof FwaiRelayApi>;
type FwaiChatClient = FwaiRelayClient["fwaiChat"];
type FwaiChatUrls = HttpApiClient.UrlBuilder<typeof FwaiRelayApi>["fwaiChat"];
type FwaiChatBotsClient = FwaiRelayClient["fwaiChatBots"];
type FwaiChatBotsUrls = HttpApiClient.UrlBuilder<typeof FwaiRelayApi>["fwaiChatBots"];
type FwaiChatBotPermissionsClient = FwaiRelayClient["fwaiChatBotPermissions"];
type FwaiChatBotPermissionsUrls = HttpApiClient.UrlBuilder<
  typeof FwaiRelayApi
>["fwaiChatBotPermissions"];
type FwaiClientSyncClient = FwaiRelayClient["fwaiClientSync"];
type FwaiClientSyncUrls = HttpApiClient.UrlBuilder<typeof FwaiRelayApi>["fwaiClientSync"];
type FwaiFeatureGuidesClient = FwaiRelayClient["fwaiFeatureGuides"];
type FwaiFeatureGuidesUrls = HttpApiClient.UrlBuilder<typeof FwaiRelayApi>["fwaiFeatureGuides"];

/** Typed refusals the chat endpoints declare beyond the relay's shared auth and internal ones. */
export type FwaiChatRelayError =
  | RelayChatNotFoundError
  | RelayChatRefusedError
  | RelayChatInviteUnavailableError
  | RelayChatRateLimitedError
  | RelayChatBotNotFoundError
  | RelayChatBotRefusedError
  | RelayClientSyncConflictError
  | RelayClientSyncClosedError;

/** Every failure a `fwaiChat` endpoint call can end in, before it is mapped. */
export type FwaiChatCallError =
  | {
      readonly [Name in keyof FwaiChatClient]: Effect.Error<ReturnType<FwaiChatClient[Name]>>;
    }[keyof FwaiChatClient]
  | {
      readonly [Name in keyof FwaiChatBotsClient]: Effect.Error<
        ReturnType<FwaiChatBotsClient[Name]>
      >;
    }[keyof FwaiChatBotsClient]
  | {
      readonly [Name in keyof FwaiChatBotPermissionsClient]: Effect.Error<
        ReturnType<FwaiChatBotPermissionsClient[Name]>
      >;
    }[keyof FwaiChatBotPermissionsClient]
  | Effect.Error<ReturnType<FwaiClientSyncClient["syncClientMessages"]>>;

/** `call relay chat` failures, in ManagedRelayClient's table of request actions. */
export const FWAI_CHAT_REQUEST_FAILED_TEXT = {
  failed: msg("Could not reach chat."),
  failedWithDetail: msg("Could not reach chat:"),
};

export interface FwaiChatDpopHeaders {
  readonly authorization: string;
  readonly dpop: string;
}

export type FwaiChatRequest<A, E extends FwaiChatCallError> = (
  | {
      readonly group?: undefined;
      /** The method and URL the DPoP proof signs. */
      readonly target: (urls: FwaiChatUrls) => {
        readonly method: HttpMethod.HttpMethod;
        readonly url: string;
      };
      readonly call: (client: FwaiChatClient, headers: FwaiChatDpopHeaders) => Effect.Effect<A, E>;
    }
  | {
      /** Group AI endpoints a member calls, signed the same way. */
      readonly group: "fwaiChatBots";
      readonly target: (urls: FwaiChatBotsUrls) => {
        readonly method: HttpMethod.HttpMethod;
        readonly url: string;
      };
      readonly call: (
        client: FwaiChatBotsClient,
        headers: FwaiChatDpopHeaders,
      ) => Effect.Effect<A, E>;
    }
  | {
      /** fwai: a group AI's permission requests, answered by its owner. */
      readonly group: "fwaiChatBotPermissions";
      readonly target: (urls: FwaiChatBotPermissionsUrls) => {
        readonly method: HttpMethod.HttpMethod;
        readonly url: string;
      };
      readonly call: (
        client: FwaiChatBotPermissionsClient,
        headers: FwaiChatDpopHeaders,
      ) => Effect.Effect<A, E>;
    }
  | {
      /** fwai: the clients' message channel, signed like chat. */
      readonly group: "fwaiClientSync";
      readonly target: (urls: FwaiClientSyncUrls) => {
        readonly method: HttpMethod.HttpMethod;
        readonly url: string;
      };
      readonly call: (
        client: FwaiClientSyncClient,
        headers: FwaiChatDpopHeaders,
      ) => Effect.Effect<A, E>;
    }
  | {
      /** fwai: which feature guides the account has seen; no part of chat but its call. */
      readonly group: "fwaiFeatureGuides";
      readonly target: (urls: FwaiFeatureGuidesUrls) => {
        readonly method: HttpMethod.HttpMethod;
        readonly url: string;
      };
      readonly call: (
        client: FwaiFeatureGuidesClient,
        headers: FwaiChatDpopHeaders,
      ) => Effect.Effect<A, E>;
    }
) & {
  /** Longer than the relay's usual request timeout: uploads. */
  readonly timeoutMs?: number;
};

export type FwaiChatCall = <A, E extends FwaiChatCallError>(input: {
  readonly clerkToken: string;
  readonly request: FwaiChatRequest<A, E>;
}) => Effect.Effect<A, ManagedRelayClientError>;

/** What `chatCall` borrows from ManagedRelayClient: its DPoP token cache, clients and errors. */
export interface FwaiChatCallDeps {
  readonly runDpopRequest: <A>(
    input: {
      readonly clerkToken: string;
      readonly scopes: ReadonlyArray<RelayDpopAccessTokenScope>;
      readonly target: { readonly method: HttpMethod.HttpMethod; readonly url: string };
    },
    request: (
      authorization: ManagedRelayAuthorization,
    ) => Effect.Effect<A, ManagedRelayClientError>,
  ) => Effect.Effect<A, ManagedRelayClientError>;
  readonly dpopHeaders: (authorization: ManagedRelayAuthorization) => FwaiChatDpopHeaders;
  readonly fwaiClient: FwaiRelayClient;
  readonly fwaiUrlBuilder: HttpApiClient.UrlBuilder<typeof FwaiRelayApi>;
  /** How a request with its own `timeoutMs` fails when it runs out. */
  readonly fwaiChatTimedOut?: typeof ManagedRelayRequestTimeoutError;
}

export function makeFwaiChatCall(
  deps: FwaiChatCallDeps,
  mapError: (cause: FwaiChatCallError) => ManagedRelayClientError,
  timeout: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<A, E | ManagedRelayClientError>,
): FwaiChatCall {
  return (input) =>
    deps
      .runDpopRequest(
        {
          clerkToken: input.clerkToken,
          scopes: [RelayEnvironmentConnectScope],
          target:
            input.request.group === "fwaiChatBots"
              ? input.request.target(deps.fwaiUrlBuilder.fwaiChatBots)
              : input.request.group === "fwaiChatBotPermissions"
                ? input.request.target(deps.fwaiUrlBuilder.fwaiChatBotPermissions)
                : input.request.group === "fwaiClientSync"
                  ? input.request.target(deps.fwaiUrlBuilder.fwaiClientSync)
                  : input.request.group === "fwaiFeatureGuides"
                    ? input.request.target(deps.fwaiUrlBuilder.fwaiFeatureGuides)
                    : input.request.target(deps.fwaiUrlBuilder.fwaiChat),
        },
        (authorization) => {
          const headers = deps.dpopHeaders(authorization);
          const request = input.request;
          const call = (
            request.group === "fwaiChatBots"
              ? request.call(deps.fwaiClient.fwaiChatBots, headers)
              : request.group === "fwaiChatBotPermissions"
                ? request.call(deps.fwaiClient.fwaiChatBotPermissions, headers)
                : request.group === "fwaiClientSync"
                  ? request.call(deps.fwaiClient.fwaiClientSync, headers)
                  : request.group === "fwaiFeatureGuides"
                    ? request.call(deps.fwaiClient.fwaiFeatureGuides, headers)
                    : request.call(deps.fwaiClient.fwaiChat, headers)
          ).pipe(Effect.mapError(mapError));
          const TimedOut = deps.fwaiChatTimedOut;
          const timeoutMs = request.timeoutMs;
          return timeoutMs === undefined || TimedOut === undefined
            ? timeout(call)
            : call.pipe(
                Effect.timeoutOrElse({
                  duration: Duration.millis(timeoutMs),
                  orElse: () =>
                    Effect.fail(
                      new TimedOut({ activity: "Relay chat call", timeoutMs, traceId: null }),
                    ),
                }),
              );
        },
      )
      .pipe(Effect.withSpan("clientRuntime.managedRelay.chatCall"), withRelayClientTracing);
}

/**
 * One request on the clients' message channel. The relay's own "closed" (404) and "another
 * account" (409) answers come back as values, so the engine can tell them from a failure.
 */
export const syncClientMessages = (
  payload: RelayClientSyncRequest,
): FwaiChatRequest<
  RelayClientSyncResponse | "closed" | "account_mismatch",
  Exclude<
    Effect.Error<ReturnType<FwaiClientSyncClient["syncClientMessages"]>>,
    RelayClientSyncClosedError | RelayClientSyncConflictError
  >
> => ({
  group: "fwaiClientSync",
  target: (urls) => ({ method: "POST", url: urls.syncClientMessages() }),
  call: (client, headers) =>
    client.syncClientMessages({ headers, payload }).pipe(
      Effect.catchTags({
        RelayClientSyncClosedError: () => Effect.succeed("closed" as const),
        RelayClientSyncConflictError: () => Effect.succeed("account_mismatch" as const),
      }),
    ),
});

type FeatureGuidesRequest = FwaiChatRequest<
  RelayFeatureGuidesResponse,
  Effect.Error<ReturnType<FwaiFeatureGuidesClient["listSeenFeatureGuides"]>>
>;

export const listSeenFeatureGuides: FeatureGuidesRequest = {
  group: "fwaiFeatureGuides",
  target: (urls) => ({ method: "GET", url: urls.listSeenFeatureGuides() }),
  call: (client, headers) => client.listSeenFeatureGuides({ headers }),
};

export const markFeatureGuideSeen = (params: FeatureGuideSeen): FeatureGuidesRequest => ({
  group: "fwaiFeatureGuides",
  target: (urls) => ({ method: "PUT", url: urls.markFeatureGuideSeen({ params }) }),
  call: (client, headers) => client.markFeatureGuideSeen({ headers, params }),
});

export const getChatPreferences: FwaiChatRequest<
  ChatPreferences,
  Effect.Error<ReturnType<FwaiChatClient["getChatPreferences"]>>
> = {
  target: (urls) => ({ method: "GET", url: urls.getChatPreferences() }),
  call: (client, headers) => client.getChatPreferences({ headers }),
};

export const setChatPreferences = (
  update: RelayChatPreferencesUpdate,
): FwaiChatRequest<
  ChatPreferences,
  Effect.Error<ReturnType<FwaiChatClient["setChatPreferences"]>>
> => ({
  target: (urls) => ({ method: "PUT", url: urls.setChatPreferences() }),
  call: (client, headers) => client.setChatPreferences({ headers, payload: update }),
});

type ChatEndpoint = keyof FwaiChatClient;
/** `Name` documents the endpoint; the error stays the union `chatCall` maps. */
type ChatRequestOf<_Name extends ChatEndpoint, A> = FwaiChatRequest<A, FwaiChatCallError>;

export const listConversations: ChatRequestOf<
  "listChatConversations",
  RelayChatConversationsResponse
> = {
  target: (urls) => ({ method: "GET", url: urls.listChatConversations({ query: {} }) }),
  call: (client, headers) => client.listChatConversations({ headers, query: {} }),
};

/** Shown and hidden conversations in one read, each marked `hidden`; older relays answer 400. */
export const listAllConversations: ChatRequestOf<
  "listChatConversations",
  RelayChatConversationsResponse
> = {
  target: (urls) => ({
    method: "GET",
    url: urls.listChatConversations({ query: { hidden: "all" } }),
  }),
  call: (client, headers) => client.listChatConversations({ headers, query: { hidden: "all" } }),
};

/** The conversations the person hid, for the list's "Hidden conversations" entry. */
export const listHiddenConversations: ChatRequestOf<
  "listChatConversations",
  RelayChatConversationsResponse
> = {
  target: (urls) => ({
    method: "GET",
    url: urls.listChatConversations({ query: { hidden: "1" } }),
  }),
  call: (client, headers) => client.listChatConversations({ headers, query: { hidden: "1" } }),
};

export const getConversation = (
  id: string,
): ChatRequestOf<"getChatConversation", RelayChatConversationResponse> => ({
  target: (urls) => ({ method: "GET", url: urls.getChatConversation({ params: { id } }) }),
  call: (client, headers) => client.getChatConversation({ headers, params: { id } }),
});

export const setHidden = (
  id: string,
  hidden: boolean,
): ChatRequestOf<"setChatHidden", RelayChatConversationResponse> => ({
  target: (urls) => ({ method: "PUT", url: urls.setChatHidden({ params: { id } }) }),
  call: (client, headers) => client.setChatHidden({ headers, params: { id }, payload: { hidden } }),
});

/** Deletes the conversation on the person's side and hides it; nobody else is affected. */
export const clearConversation = (
  id: string,
): ChatRequestOf<"clearChatConversation", RelayChatConversationResponse> => ({
  target: (urls) => ({ method: "POST", url: urls.clearChatConversation({ params: { id } }) }),
  call: (client, headers) => client.clearChatConversation({ headers, params: { id } }),
});

export const openDm = (
  userId: string,
): ChatRequestOf<"openChatDm", RelayChatConversationResponse> => ({
  target: (urls) => ({ method: "POST", url: urls.openChatDm() }),
  call: (client, headers) => client.openChatDm({ headers, payload: { userId } }),
});

export const listMessages = (
  id: string,
  query: {
    readonly after?: number;
    readonly before?: number;
    readonly changedAfter?: number;
    readonly limit?: number;
  },
): ChatRequestOf<"listChatMessages", RelayChatMessagesResponse> => ({
  target: (urls) => ({ method: "GET", url: urls.listChatMessages({ params: { id }, query }) }),
  call: (client, headers) => client.listChatMessages({ headers, params: { id }, query }),
});

export const sendMessage = (
  id: string,
  payload: {
    readonly clientMessageId: string;
    readonly body: string;
    readonly mentions?: ReadonlyArray<ChatMention>;
    readonly attachmentIds?: ReadonlyArray<string>;
  },
): ChatRequestOf<"sendChatMessage", RelayChatSendResponse> => ({
  target: (urls) => ({ method: "POST", url: urls.sendChatMessage({ params: { id } }) }),
  call: (client, headers) => client.sendChatMessage({ headers, params: { id }, payload }),
});

export const editMessage = (
  id: string,
  seq: number,
  payload: { readonly body: string; readonly mentions?: ReadonlyArray<ChatMention> },
): ChatRequestOf<"editChatMessage", RelayChatMessageResponse> => ({
  target: (urls) => ({ method: "PATCH", url: urls.editChatMessage({ params: { id, seq } }) }),
  call: (client, headers) => client.editChatMessage({ headers, params: { id, seq }, payload }),
});

export const deleteMessage = (
  id: string,
  seq: number,
): ChatRequestOf<"deleteChatMessage", RelayChatMessageResponse> => ({
  target: (urls) => ({ method: "DELETE", url: urls.deleteChatMessage({ params: { id, seq } }) }),
  call: (client, headers) => client.deleteChatMessage({ headers, params: { id, seq } }),
});

/** The least an upload may take before it times out; the relay caps a video at 50 MB. */
export const CHAT_ATTACHMENT_UPLOAD_TIMEOUT_MS = 120_000;
/** The slowest upload rate a large file is given time for: 50 MB in about 13 minutes. */
const CHAT_ATTACHMENT_UPLOAD_MIN_BYTES_PER_SECOND = 64 * 1024;

/** How long an upload of this many bytes may take: two minutes, more for large files. */
export const chatAttachmentUploadTimeoutMs = (sizeBytes: number): number =>
  Math.max(
    CHAT_ATTACHMENT_UPLOAD_TIMEOUT_MS,
    Math.ceil((sizeBytes / CHAT_ATTACHMENT_UPLOAD_MIN_BYTES_PER_SECOND) * 1000),
  );

/**
 * A body the platform holds (React Native's native Blob), sent in place of the typed client's
 * encoded payload while set. React Native turns a byte array body into base64 in JS; a Blob goes
 * to the native side as it is.
 */
export class FwaiUploadBody extends Context.Reference<Blob | null>(
  "@t3tools/client-runtime/relay/fwaiChatRelay/FwaiUploadBody",
  { defaultValue: () => null },
) {}

/**
 * The relay API client's `transformClient`: swaps in `FwaiUploadBody` while a call sets it, and
 * leaves every other request alone. It runs per attempt, so a DPoP retry sends the Blob again.
 */
export const fwaiUploadBodyClient = (client: HttpClient.HttpClient): HttpClient.HttpClient =>
  HttpClient.mapRequestEffect(client, (request) =>
    Effect.map(FwaiUploadBody, (body) =>
      body === null
        ? request
        : HttpClientRequest.setBody(
            request,
            HttpBody.raw(body, {
              contentType: "application/octet-stream",
              contentLength: body.size,
            }),
          ),
    ),
  );

/** ManagedRelayClient's options for the fwai API client: its base URL and the body swap. */
export const apiOptions = (baseUrl: string) => ({ baseUrl, transformClient: fwaiUploadBodyClient });

/** Bytes (web, environment) go as the typed payload; a Blob is swapped in by the transform. */
export const uploadAttachment = (
  id: string,
  name: string,
  body: Uint8Array | Blob,
): ChatRequestOf<"uploadChatAttachment", RelayChatAttachmentUploadResponse> => ({
  target: (urls) => ({
    method: "POST",
    url: urls.uploadChatAttachment({ params: { id }, query: { name } }),
  }),
  call: (client, headers) =>
    body instanceof Uint8Array
      ? client.uploadChatAttachment({ headers, params: { id }, query: { name }, payload: body })
      : client
          .uploadChatAttachment({
            headers,
            params: { id },
            query: { name },
            payload: new Uint8Array(0),
          })
          .pipe(Effect.provideService(FwaiUploadBody, body)),
  timeoutMs: chatAttachmentUploadTimeoutMs(body instanceof Uint8Array ? body.length : body.size),
});

export const linkAttachments = (
  id: string,
  ids: ReadonlyArray<string>,
): ChatRequestOf<"linkChatAttachments", RelayChatAttachmentLinksResponse> => ({
  target: (urls) => ({ method: "POST", url: urls.linkChatAttachments({ params: { id } }) }),
  call: (client, headers) =>
    client.linkChatAttachments({ headers, params: { id }, payload: { ids } }),
});

export const markRead = (
  id: string,
  seq: number,
): ChatRequestOf<"markChatRead", RelayChatReadResponse> => ({
  target: (urls) => ({ method: "POST", url: urls.markChatRead({ params: { id } }) }),
  call: (client, headers) => client.markChatRead({ headers, params: { id }, payload: { seq } }),
});

/** Tells the relay a device of the account holds these messages, so it may drop them. */
export const markDelivered = (
  cursors: RelayChatDeliveredRequest["cursors"],
): ChatRequestOf<"markChatDelivered", RelayChatDeliveredResponse> => ({
  target: (urls) => ({ method: "POST", url: urls.markChatDelivered() }),
  call: (client, headers) => client.markChatDelivered({ headers, payload: { cursors } }),
});

export const listContacts: ChatRequestOf<"listChatContacts", RelayChatContactsResponse> = {
  target: (urls) => ({ method: "GET", url: urls.listChatContacts() }),
  call: (client, headers) => client.listChatContacts({ headers }),
};

export const removeContact = (
  userId: string,
): ChatRequestOf<"removeChatContact", RelayChatContactsResponse> => ({
  target: (urls) => ({ method: "DELETE", url: urls.removeChatContact({ params: { userId } }) }),
  call: (client, headers) => client.removeChatContact({ headers, params: { userId } }),
});

export const listBlocks: ChatRequestOf<"listChatBlocks", RelayChatBlocksResponse> = {
  target: (urls) => ({ method: "GET", url: urls.listChatBlocks() }),
  call: (client, headers) => client.listChatBlocks({ headers }),
};

export const blockUser = (
  userId: string,
): ChatRequestOf<"blockChatUser", RelayChatBlocksResponse> => ({
  target: (urls) => ({ method: "PUT", url: urls.blockChatUser({ params: { userId } }) }),
  call: (client, headers) => client.blockChatUser({ headers, params: { userId } }),
});

export const unblockUser = (
  userId: string,
): ChatRequestOf<"unblockChatUser", RelayChatBlocksResponse> => ({
  target: (urls) => ({ method: "DELETE", url: urls.unblockChatUser({ params: { userId } }) }),
  call: (client, headers) => client.unblockChatUser({ headers, params: { userId } }),
});

export const createContactInvite: ChatRequestOf<"createChatInvite", RelayChatInviteCreated> = {
  target: (urls) => ({ method: "POST", url: urls.createChatInvite() }),
  call: (client, headers) => client.createChatInvite({ headers, payload: { kind: "contact" } }),
};

export const previewInvite = (
  token: string,
): ChatRequestOf<"previewChatInvite", RelayChatInvitePreview> => ({
  target: (urls) => ({ method: "GET", url: urls.previewChatInvite({ params: { token } }) }),
  call: (client, headers) => client.previewChatInvite({ headers, params: { token } }),
});

export const acceptInvite = (
  token: string,
): ChatRequestOf<"acceptChatInvite", RelayChatInviteAcceptResponse> => ({
  target: (urls) => ({ method: "POST", url: urls.acceptChatInvite({ params: { token } }) }),
  call: (client, headers) => client.acceptChatInvite({ headers, params: { token } }),
});

// Groups.

export const createGroup = (
  title: string,
): ChatRequestOf<"createChatGroup", RelayChatConversationResponse> => ({
  target: (urls) => ({ method: "POST", url: urls.createChatGroup() }),
  call: (client, headers) => client.createChatGroup({ headers, payload: { title } }),
});

export const setMuted = (
  id: string,
  muted: boolean,
): ChatRequestOf<"setChatMuted", RelayChatConversationResponse> => ({
  target: (urls) => ({ method: "PUT", url: urls.setChatMuted({ params: { id } }) }),
  call: (client, headers) => client.setChatMuted({ headers, params: { id }, payload: { muted } }),
});

export const renameGroup = (
  id: string,
  title: string,
): ChatRequestOf<"renameChatGroup", RelayChatConversationResponse> => ({
  target: (urls) => ({ method: "PUT", url: urls.renameChatGroup({ params: { id } }) }),
  call: (client, headers) =>
    client.renameChatGroup({ headers, params: { id }, payload: { title } }),
});

export const setMemberRole = (
  id: string,
  userId: string,
  role: "admin" | "member",
): ChatRequestOf<"setChatMemberRole", RelayChatConversationResponse> => ({
  target: (urls) => ({ method: "PUT", url: urls.setChatMemberRole({ params: { id, userId } }) }),
  call: (client, headers) =>
    client.setChatMemberRole({ headers, params: { id, userId }, payload: { role } }),
});

export const removeMember = (
  id: string,
  userId: string,
): ChatRequestOf<"removeChatMember", RelayChatConversationResponse> => ({
  target: (urls) => ({ method: "DELETE", url: urls.removeChatMember({ params: { id, userId } }) }),
  call: (client, headers) => client.removeChatMember({ headers, params: { id, userId } }),
});

export const leaveGroup = (
  id: string,
): ChatRequestOf<"leaveChatGroup", RelayChatConversationResponse> => ({
  target: (urls) => ({ method: "POST", url: urls.leaveChatGroup({ params: { id } }) }),
  call: (client, headers) => client.leaveChatGroup({ headers, params: { id } }),
});

export const transferGroup = (
  id: string,
  userId: string,
): ChatRequestOf<"transferChatGroup", RelayChatConversationResponse> => ({
  target: (urls) => ({ method: "POST", url: urls.transferChatGroup({ params: { id } }) }),
  call: (client, headers) =>
    client.transferChatGroup({ headers, params: { id }, payload: { userId } }),
});

export const dissolveGroup = (
  id: string,
): ChatRequestOf<"dissolveChatGroup", RelayChatConversationResponse> => ({
  target: (urls) => ({ method: "DELETE", url: urls.dissolveChatGroup({ params: { id } }) }),
  call: (client, headers) => client.dissolveChatGroup({ headers, params: { id } }),
});

export const createGroupLink = (
  conversationId: string,
  options: { readonly expiresInSeconds: number; readonly maxUses: number },
): ChatRequestOf<"createChatInvite", RelayChatInviteCreated> => ({
  target: (urls) => ({ method: "POST", url: urls.createChatInvite() }),
  call: (client, headers) =>
    client.createChatInvite({ headers, payload: { kind: "group", conversationId, ...options } }),
});

export const listGroupLinks = (
  id: string,
): ChatRequestOf<"listChatGroupLinks", RelayChatGroupLinksResponse> => ({
  target: (urls) => ({ method: "GET", url: urls.listChatGroupLinks({ params: { id } }) }),
  call: (client, headers) => client.listChatGroupLinks({ headers, params: { id } }),
});

export const revokeGroupLink = (
  id: string,
  inviteId: string,
): ChatRequestOf<"revokeChatGroupLink", RelayChatGroupLinksResponse> => ({
  target: (urls) => ({
    method: "DELETE",
    url: urls.revokeChatGroupLink({ params: { id, inviteId } }),
  }),
  call: (client, headers) => client.revokeChatGroupLink({ headers, params: { id, inviteId } }),
});

export const joinGroup = (
  token: string,
): ChatRequestOf<"joinChatGroup", RelayChatConversationResponse> => ({
  target: (urls) => ({ method: "POST", url: urls.joinChatGroup({ params: { token } }) }),
  call: (client, headers) => client.joinChatGroup({ headers, params: { token } }),
});

export const inviteContacts = (
  id: string,
  userIds: ReadonlyArray<string>,
): ChatRequestOf<"inviteChatContacts", RelayChatInviteContactsResponse> => ({
  target: (urls) => ({ method: "POST", url: urls.inviteChatContacts({ params: { id } }) }),
  call: (client, headers) =>
    client.inviteChatContacts({ headers, params: { id }, payload: { userIds } }),
});

export const listGroupInvitations = (
  id: string,
): ChatRequestOf<"listChatGroupInvitations", RelayChatInvitationsResponse> => ({
  target: (urls) => ({ method: "GET", url: urls.listChatGroupInvitations({ params: { id } }) }),
  call: (client, headers) => client.listChatGroupInvitations({ headers, params: { id } }),
});

export const listInvitations: ChatRequestOf<"listChatInvitations", RelayChatInvitationsResponse> = {
  target: (urls) => ({ method: "GET", url: urls.listChatInvitations() }),
  call: (client, headers) => client.listChatInvitations({ headers }),
};

export const previewInvitation = (
  invitationId: string,
): ChatRequestOf<"previewChatInvitation", RelayChatInvitationPreview> => ({
  target: (urls) => ({
    method: "GET",
    url: urls.previewChatInvitation({ params: { invitationId } }),
  }),
  call: (client, headers) => client.previewChatInvitation({ headers, params: { invitationId } }),
});

export const acceptInvitation = (
  invitationId: string,
): ChatRequestOf<"acceptChatInvitation", RelayChatConversationResponse> => ({
  target: (urls) => ({
    method: "POST",
    url: urls.acceptChatInvitation({ params: { invitationId } }),
  }),
  call: (client, headers) => client.acceptChatInvitation({ headers, params: { invitationId } }),
});

export const declineInvitation = (
  invitationId: string,
): ChatRequestOf<"declineChatInvitation", RelayChatInvitationsResponse> => ({
  target: (urls) => ({
    method: "POST",
    url: urls.declineChatInvitation({ params: { invitationId } }),
  }),
  call: (client, headers) => client.declineChatInvitation({ headers, params: { invitationId } }),
});

export const revokeInvitation = (
  invitationId: string,
): ChatRequestOf<"revokeChatInvitation", RelayChatInvitationsResponse> => ({
  target: (urls) => ({
    method: "DELETE",
    url: urls.revokeChatInvitation({ params: { invitationId } }),
  }),
  call: (client, headers) => client.revokeChatInvitation({ headers, params: { invitationId } }),
});

// Contact requests.

export const listContactRequests: ChatRequestOf<
  "listChatContactRequests",
  RelayChatContactRequestsResponse
> = {
  target: (urls) => ({ method: "GET", url: urls.listChatContactRequests() }),
  call: (client, headers) => client.listChatContactRequests({ headers }),
};

export const addContact = (
  query: string,
): ChatRequestOf<"addChatContact", RelayChatAddContactResponse> => ({
  target: (urls) => ({ method: "POST", url: urls.addChatContact() }),
  call: (client, headers) => client.addChatContact({ headers, payload: { query } }),
});

export const acceptContactRequest = (
  requestId: string,
): ChatRequestOf<"acceptChatContactRequest", RelayChatContactRequestAcceptResponse> => ({
  target: (urls) => ({
    method: "POST",
    url: urls.acceptChatContactRequest({ params: { requestId } }),
  }),
  call: (client, headers) => client.acceptChatContactRequest({ headers, params: { requestId } }),
});

export const ignoreContactRequest = (
  requestId: string,
): ChatRequestOf<"ignoreChatContactRequest", RelayChatContactRequestsResponse> => ({
  target: (urls) => ({
    method: "POST",
    url: urls.ignoreChatContactRequest({ params: { requestId } }),
  }),
  call: (client, headers) => client.ignoreChatContactRequest({ headers, params: { requestId } }),
});

export const blockContactRequest = (
  requestId: string,
): ChatRequestOf<"blockChatContactRequest", RelayChatContactRequestsResponse> => ({
  target: (urls) => ({
    method: "POST",
    url: urls.blockChatContactRequest({ params: { requestId } }),
  }),
  call: (client, headers) => client.blockChatContactRequest({ headers, params: { requestId } }),
});

export const withdrawContactRequest = (
  requestId: string,
): ChatRequestOf<"withdrawChatContactRequest", RelayChatContactRequestsResponse> => ({
  target: (urls) => ({
    method: "DELETE",
    url: urls.withdrawChatContactRequest({ params: { requestId } }),
  }),
  call: (client, headers) => client.withdrawChatContactRequest({ headers, params: { requestId } }),
});

// Group AIs.

type BotsRequest = FwaiChatRequest<RelayChatBotsResponse, FwaiChatCallError>;

export const listBots = (id: string): BotsRequest => ({
  group: "fwaiChatBots",
  target: (urls) => ({ method: "GET", url: urls.listChatBots({ params: { id } }) }),
  call: (client, headers) => client.listChatBots({ headers, params: { id } }),
});

export const updateBot = (
  id: string,
  botId: string,
  payload: RelayChatBotUpdateRequest,
): BotsRequest => ({
  group: "fwaiChatBots",
  target: (urls) => ({ method: "PUT", url: urls.updateChatBot({ params: { id, botId } }) }),
  call: (client, headers) => client.updateChatBot({ headers, params: { id, botId }, payload }),
});

/** fwai: whoever holds `chat.bots.cap` sets the group's cap on its bots; null lifts it. */
export const setBotCap = (id: string, cap: ChatBotGroupCap): BotsRequest => ({
  group: "fwaiChatBots",
  target: (urls) => ({ method: "PUT", url: urls.setChatBotCap({ params: { id } }) }),
  call: (client, headers) => client.setChatBotCap({ headers, params: { id }, payload: { cap } }),
});

export const removeBot = (id: string, botId: string): BotsRequest => ({
  group: "fwaiChatBots",
  target: (urls) => ({ method: "DELETE", url: urls.removeChatBot({ params: { id, botId } }) }),
  call: (client, headers) => client.removeChatBot({ headers, params: { id, botId } }),
});

export const cancelBotDelivery = (id: string, deliveryId: string): BotsRequest => ({
  group: "fwaiChatBots",
  target: (urls) => ({
    method: "POST",
    url: urls.cancelChatBotDelivery({ params: { id, deliveryId } }),
  }),
  call: (client, headers) => client.cancelChatBotDelivery({ headers, params: { id, deliveryId } }),
});

export const retryBotDelivery = (id: string, deliveryId: string): BotsRequest => ({
  group: "fwaiChatBots",
  target: (urls) => ({
    method: "POST",
    url: urls.retryChatBotDelivery({ params: { id, deliveryId } }),
  }),
  call: (client, headers) => client.retryChatBotDelivery({ headers, params: { id, deliveryId } }),
});

type PermissionRequestsRequest = FwaiChatRequest<
  RelayChatBotPermissionRequestsResponse,
  FwaiChatCallError
>;

/** fwai: every permission card of the caller's own AIs, across groups. */
export const listBotPermissionRequests: PermissionRequestsRequest = {
  group: "fwaiChatBotPermissions",
  target: (urls) => ({ method: "GET", url: urls.listChatBotPermissionRequests() }),
  call: (client, headers) => client.listChatBotPermissionRequests({ headers }),
};

export const decideBotPermissionRequest = (
  id: string,
  requestId: string,
  payload: RelayChatBotPermissionDecisionRequest,
): PermissionRequestsRequest => ({
  group: "fwaiChatBotPermissions",
  target: (urls) => ({
    method: "POST",
    url: urls.decideChatBotPermissionRequest({ params: { id, requestId } }),
  }),
  call: (client, headers) =>
    client.decideChatBotPermissionRequest({ headers, params: { id, requestId }, payload }),
});

export const cancelBotPermissionRequest = (id: string, requestId: string): BotsRequest => ({
  group: "fwaiChatBotPermissions",
  target: (urls) => ({
    method: "POST",
    url: urls.cancelChatBotPermissionRequest({ params: { id, requestId } }),
  }),
  call: (client, headers) =>
    client.cancelChatBotPermissionRequest({ headers, params: { id, requestId } }),
});

export const pauseBotPermissionRequests = (
  id: string,
  botId: string,
  paused: boolean,
): PermissionRequestsRequest => ({
  group: "fwaiChatBotPermissions",
  target: (urls) => ({
    method: "PUT",
    url: urls.pauseChatBotPermissionRequests({ params: { id, botId } }),
  }),
  call: (client, headers) =>
    client.pauseChatBotPermissionRequests({ headers, params: { id, botId }, payload: { paused } }),
});

export const stopBotChain = (id: string, chainId: string): BotsRequest => ({
  group: "fwaiChatBots",
  target: (urls) => ({ method: "POST", url: urls.stopChatBotChain({ params: { id, chainId } }) }),
  call: (client, headers) => client.stopChatBotChain({ headers, params: { id, chainId } }),
});

export const setBotScheduleEnabled = (
  id: string,
  botId: string,
  scheduleId: string,
  enabled: boolean,
): BotsRequest => ({
  group: "fwaiChatBots",
  target: (urls) => ({
    method: "PUT",
    url: urls.setChatBotScheduleEnabled({ params: { id, botId, scheduleId } }),
  }),
  call: (client, headers) =>
    client.setChatBotScheduleEnabled({
      headers,
      params: { id, botId, scheduleId },
      payload: { enabled },
    }),
});

/** As a group owner or admin, confirms the task as it was shown (`updatedAt`). */
export const confirmBotSchedule = (
  id: string,
  botId: string,
  scheduleId: string,
  updatedAt: string,
): BotsRequest => ({
  group: "fwaiChatBots",
  target: (urls) => ({
    method: "PUT",
    url: urls.confirmChatBotSchedule({ params: { id, botId, scheduleId } }),
  }),
  call: (client, headers) =>
    client.confirmChatBotSchedule({
      headers,
      params: { id, botId, scheduleId },
      payload: { updatedAt },
    }),
});

export const deleteBotSchedule = (id: string, botId: string, scheduleId: string): BotsRequest => ({
  group: "fwaiChatBots",
  target: (urls) => ({
    method: "DELETE",
    url: urls.deleteChatBotSchedule({ params: { id, botId, scheduleId } }),
  }),
  call: (client, headers) =>
    client.deleteChatBotSchedule({ headers, params: { id, botId, scheduleId } }),
});
