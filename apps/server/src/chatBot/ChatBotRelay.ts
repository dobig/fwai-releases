import {
  type ChatBot,
  ChatBotDeliveryId,
  ChatBotId,
  ChatBotScheduleId,
  type ChatBotSchedule,
  type RelayChatBotAddRequest,
  type RelayChatBotRegisterRequest,
  type RelayChatBotDeliveryStateRequest,
  type RelayChatBotFireResponse,
  type RelayChatBotGroupResponse,
  type RelayChatBotPermissionAskRequest,
  type RelayChatBotPermissionAskResponse,
  type RelayChatBotHistoryResponse,
  type RelayChatBotAttachmentResponse,
  type RelayChatBotAttachmentUploadResponse,
  CHAT_ATTACHMENT_UPLOAD_MAX_BYTES,
  type RelayChatBotCloseRequest,
  type RelayChatBotProgressRequest,
  type RelayChatBotReplyRequest,
  type RelayChatBotResolveResponse,
  type RelayChatBotScheduleUpsertRequest,
  type RelayChatBotStatusRequest,
  type RelayChatBotSyncResponse,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { readRelayConnection } from "../cloud/config.ts";
import { makeFwaiRelayEnvironmentClient } from "../relay/fwaiRelayEnvironmentClient.ts";

/**
 * `ok`: the relay took it. `closed`: the delivery finished, was cancelled or expired there (or
 * the bot is not this environment's): drop it. `unreachable`: try again at the next sync.
 */
export type ChatBotRelayOutcome = "ok" | "closed" | "unreachable";

/**
 * A reply's outcome; `attachments_gone`: a file it named is no longer there, nothing posted.
 * `not_permitted`: the bot may no longer post here, or attach files; nothing posted.
 */
export type ChatBotReplyOutcome = ChatBotRelayOutcome | "attachments_gone" | "not_permitted";

/** With `ok`, the group message the reply is, when the relay says. */
export interface ChatBotReplyResult {
  readonly outcome: ChatBotReplyOutcome;
  readonly seq: number | null;
}

/** A progress post's outcome; `unsupported`: the relay is an older build without the route. */
export type ChatBotProgressOutcome = ChatBotReplyOutcome | "unsupported";

export type ChatBotHistoryOutcome =
  | { readonly type: "ok"; readonly page: RelayChatBotHistoryResponse }
  | { readonly type: "refused"; readonly code: string }
  | { readonly type: "unreachable" };

/**
 * A refusal carries the relay's code (`chat_bot_not_found` when the mirror is gone).
 * `unsupported`: the relay answered but has no such route (an older build).
 */
export type ChatBotRelayCall<A> =
  | { readonly type: "ok"; readonly value: A }
  | { readonly type: "refused"; readonly code: string }
  | { readonly type: "unreachable"; readonly unsupported?: true };

export type ChatBotRegisterOutcome =
  | { readonly type: "ok"; readonly bot: ChatBot }
  | { readonly type: "refused"; readonly code: string }
  | { readonly type: "unreachable" };

const originOf = (url: string) => {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};

/** At least two minutes, and long enough for 64 KB/s, as a person's upload from a client. */
const transferTimeout = (bytes: number) =>
  Duration.millis(Math.max(2 * 60 * 1000, Math.ceil(bytes / (64 * 1024)) * 1000));

/**
 * The bytes behind an attachment link, fetched only from the relay this environment is linked
 * to and never through a redirect, so a link cannot point the download anywhere else. Null when
 * it is refused, gone, too large, or not read in time (the timeout covers the body too).
 */
export const downloadAttachment = Effect.fn("ChatBotRelay.downloadAttachment")(
  function* (
    url: string,
    relayUrl: string,
    timeout: Duration.Input = transferTimeout(CHAT_ATTACHMENT_UPLOAD_MAX_BYTES),
  ) {
    const origin = originOf(url);
    if (origin === null || origin !== originOf(relayUrl)) return null;
    return yield* Effect.gen(function* () {
      const response = yield* HttpClient.get(url);
      if (response.status !== 200) return null;
      const length = Number(response.headers["content-length"] ?? "0");
      if (length > CHAT_ATTACHMENT_UPLOAD_MAX_BYTES) return null;
      const bytes = new Uint8Array(yield* response.arrayBuffer);
      return bytes.length > CHAT_ATTACHMENT_UPLOAD_MAX_BYTES ? null : bytes;
    }).pipe(Effect.timeout(timeout));
  },
  Effect.provide(FetchHttpClient.layer),
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
  (effect) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Chat attachment download failed", { cause }).pipe(Effect.as(null)),
      ),
    ),
);

/** This environment's side of group chat bots, spoken with the environment credential. */
export class ChatBotRelay extends Context.Service<
  ChatBotRelay,
  {
    /** Null while fwai Connect is not linked or cannot be reached. */
    readonly sync: Effect.Effect<RelayChatBotSyncResponse | null>;
    readonly reportDelivery: (
      deliveryId: string,
      state: RelayChatBotDeliveryStateRequest["state"],
      /** With `failed`: why, for the group's starter and the bot's owner. */
      failure?: RelayChatBotDeliveryStateRequest["failure"],
      /** With `waiting_for_owner`: the thread the approval waits in, for the owner's push. */
      threadId?: RelayChatBotDeliveryStateRequest["threadId"],
      /** With `running`: its background phase, null while its turns run. */
      background?: RelayChatBotDeliveryStateRequest["background"],
    ) => Effect.Effect<ChatBotRelayOutcome>;
    /** A turn's answer while the delivery's background work goes on; it stays open. */
    readonly progress: (
      deliveryId: string,
      progress: RelayChatBotProgressRequest,
    ) => Effect.Effect<{ readonly outcome: ChatBotProgressOutcome; readonly seq: number | null }>;
    /** Ends a delivery whose last progress was its answer, waking the AIs its last turn named. */
    readonly close: (
      deliveryId: string,
      close: RelayChatBotCloseRequest,
    ) => Effect.Effect<ChatBotRelayOutcome | "unsupported">;
    readonly reply: (
      deliveryId: string,
      reply: RelayChatBotReplyRequest,
    ) => Effect.Effect<ChatBotReplyResult>;
    /** A file for the delivery's reply; the relay decides its type and counts the upload. */
    readonly uploadAttachment: (
      deliveryId: string,
      name: string,
      bytes: Uint8Array,
    ) => Effect.Effect<ChatBotRelayCall<RelayChatBotAttachmentUploadResponse>>;
    readonly reportBotStatus: (
      botId: string,
      status: RelayChatBotStatusRequest["status"],
    ) => Effect.Effect<ChatBotRelayOutcome>;
    /** This environment is shutting down: its groups see its AIs offline until it syncs. */
    readonly reportOffline: Effect.Effect<ChatBotRelayOutcome>;
    readonly history: (
      deliveryId: string,
      query: { readonly before?: number | undefined; readonly limit?: number | undefined },
    ) => Effect.Effect<ChatBotHistoryOutcome>;
    /** `fwai_chat_group_read`: the group as a member reads it, while the delivery is open. */
    readonly group: (
      deliveryId: string,
    ) => Effect.Effect<ChatBotRelayCall<RelayChatBotGroupResponse>>;
    /** fwai: asks the bot's owner for permissions the delivery lacks (the permissions design §7). */
    readonly askPermissions: (
      deliveryId: string,
      payload: RelayChatBotPermissionAskRequest,
    ) => Effect.Effect<ChatBotRelayCall<RelayChatBotPermissionAskResponse>>;
    /** Marks the bot's own earlier replies in the delivery's group handled; all or none. */
    readonly resolve: (
      deliveryId: string,
      seqs: ReadonlyArray<number>,
    ) => Effect.Effect<ChatBotRelayCall<RelayChatBotResolveResponse>>;
    /** A download link for an attachment the delivery may read. */
    readonly attachment: (
      deliveryId: string,
      attachmentId: string,
    ) => Effect.Effect<ChatBotRelayCall<RelayChatBotAttachmentResponse>>;
    /** The bytes behind a link; null when it no longer serves them or is too large. */
    readonly download: (url: string) => Effect.Effect<Uint8Array | null>;
    /** Mirrors a group scheduled task; the relay caps each bot at 10. */
    readonly putSchedule: (
      botId: string,
      scheduleId: string,
      request: RelayChatBotScheduleUpsertRequest,
    ) => Effect.Effect<ChatBotRelayCall<ChatBotSchedule>>;
    /** fwai: a bot's own request names its open delivery; its owner's local delete, none. */
    readonly dropSchedule: (
      botId: string,
      scheduleId: string,
      requestDeliveryId?: string,
    ) => Effect.Effect<ChatBotRelayOutcome>;
    /** A due group task: the relay checks it again and, if it may run, returns its delivery. */
    /** `queue`: a webhook request, which the relay keeps in order rather than skips. */
    readonly fireSchedule: (
      botId: string,
      scheduleId: string,
      fireKey: string,
      options?: { readonly queue?: boolean },
    ) => Effect.Effect<ChatBotRelayCall<RelayChatBotFireResponse>>;
    /** Binds a thread here to a group; refusals carry the relay's code. */
    readonly register: (
      request: RelayChatBotRegisterRequest,
    ) => Effect.Effect<ChatBotRegisterOutcome>;
    /** `fwai_chat_add_bot`: the delivery's bot adds a thread here to its group. */
    readonly addByBot: (
      deliveryId: string,
      request: RelayChatBotAddRequest,
    ) => Effect.Effect<ChatBotRegisterOutcome>;
  }
>()("t3/chatBot/ChatBotRelay") {}

const refusalCode = (error: unknown): string | undefined => {
  if (typeof error !== "object" || error === null || !("_tag" in error)) return undefined;
  if (error._tag === "RelayChatBotNotFoundError") return "chat_bot_not_found";
  if (error._tag === "RelayChatBotRefusedError" && "code" in error) return String(error.code);
  return undefined;
};

/** A 404 whose body no declared error decodes: the relay is up but lacks the route. */
export const isMissingRoute = (error: unknown) =>
  HttpClientError.isHttpClientError(error) && error.response?.status === 404;

export const layer = Layer.effect(
  ChatBotRelay,
  Effect.gen(function* () {
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const client = readRelayConnection.pipe(
      Effect.flatMap((connection) =>
        connection === null ? Effect.succeed(null) : makeFwaiRelayEnvironmentClient(connection),
      ),
      Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
    );
    type Client = NonNullable<Effect.Success<typeof client>>;
    type CallResult<A> = ChatBotRelayCall<A>;
    const unreachable = { type: "unreachable" } as const;
    /** A refusal is an answer; only a failure to ask at all is `unreachable`. */
    const call = Effect.fn("ChatBotRelay.call")(
      function* <A, E>(
        operation: string,
        run: (relay: Client) => Effect.Effect<A, E>,
        timeout: Duration.Input = "15 seconds",
      ) {
        const relay = yield* client;
        if (relay === null) return unreachable as CallResult<A>;
        const result = yield* run(relay).pipe(Effect.timeout(timeout), Effect.result);
        if (result._tag === "Success")
          return { type: "ok", value: result.success } as CallResult<A>;
        const code = refusalCode(result.failure);
        if (code !== undefined) return { type: "refused", code } as CallResult<A>;
        yield* Effect.logWarning("fwai Connect did not take a chat bot call", {
          operation,
          error: result.failure,
        });
        return (
          isMissingRoute(result.failure) ? { ...unreachable, unsupported: true } : unreachable
        ) as CallResult<A>;
      },
      (effect, operation) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("fwai Connect did not take a chat bot call", {
              operation,
              cause,
            }).pipe(Effect.as(unreachable)),
          ),
        ),
    );
    const outcome = (
      result: { type: "ok" } | { type: "refused"; code: string } | { type: "unreachable" },
    ): ChatBotRelayOutcome =>
      result.type === "ok" ? "ok" : result.type === "refused" ? "closed" : "unreachable";

    return ChatBotRelay.of({
      sync: call("sync", (relay) => relay.fwaiChatBots.syncChatBots()).pipe(
        Effect.map((result) => (result.type === "ok" ? result.value : null)),
        Effect.withSpan("ChatBotRelay.sync"),
      ),
      reportDelivery: Effect.fn("ChatBotRelay.reportDelivery")(
        function* (deliveryId, state, failure, threadId, background) {
          return outcome(
            yield* call("reportDelivery", (relay) =>
              relay.fwaiChatBots.reportChatBotDelivery({
                params: { deliveryId: ChatBotDeliveryId.make(deliveryId) },
                payload: {
                  state,
                  ...(failure === undefined ? {} : { failure }),
                  ...(threadId === undefined ? {} : { threadId }),
                  ...(background === undefined ? {} : { background }),
                },
              }),
            ),
          );
        },
      ),
      progress: Effect.fn("ChatBotRelay.progress")(function* (deliveryId, payload) {
        const result = yield* call("progress", (relay) =>
          relay.fwaiChatBots.progressChatBotDelivery({
            params: { deliveryId: ChatBotDeliveryId.make(deliveryId) },
            payload,
          }),
        );
        return {
          outcome:
            result.type === "unreachable" && "unsupported" in result
              ? "unsupported"
              : result.type === "refused" && result.code === "attachment_unavailable"
                ? "attachments_gone"
                : result.type === "refused" && result.code === "not_permitted"
                  ? "not_permitted"
                  : outcome(result),
          seq: result.type === "ok" ? result.value.seq : null,
        };
      }),
      close: Effect.fn("ChatBotRelay.close")(function* (deliveryId, payload) {
        const result = yield* call("close", (relay) =>
          relay.fwaiChatBots.closeChatBotDelivery({
            params: { deliveryId: ChatBotDeliveryId.make(deliveryId) },
            payload,
          }),
        );
        return result.type === "unreachable" && "unsupported" in result
          ? "unsupported"
          : outcome(result);
      }),
      reply: Effect.fn("ChatBotRelay.reply")(function* (deliveryId, payload) {
        const result = yield* call("reply", (relay) =>
          relay.fwaiChatBots.replyChatBotDelivery({
            params: { deliveryId: ChatBotDeliveryId.make(deliveryId) },
            payload,
          }),
        );
        return {
          outcome:
            result.type === "refused" && result.code === "attachment_unavailable"
              ? "attachments_gone"
              : result.type === "refused" && result.code === "not_permitted"
                ? "not_permitted"
                : outcome(result),
          seq: result.type === "ok" ? result.value.seq : null,
        };
      }),
      uploadAttachment: Effect.fn("ChatBotRelay.uploadAttachment")(
        function* (deliveryId, name, bytes) {
          return yield* call(
            "uploadAttachment",
            (relay) =>
              relay.fwaiChatBots.uploadChatBotAttachment({
                params: { deliveryId: ChatBotDeliveryId.make(deliveryId) },
                query: { name },
                payload: bytes,
              }),
            transferTimeout(bytes.length),
          );
        },
      ),
      reportBotStatus: Effect.fn("ChatBotRelay.reportBotStatus")(function* (botId, status) {
        return outcome(
          yield* call("reportBotStatus", (relay) =>
            relay.fwaiChatBots.reportChatBotStatus({
              params: { botId: ChatBotId.make(botId) },
              payload: { status },
            }),
          ),
        );
      }),
      reportOffline: call("reportOffline", (relay) =>
        relay.fwaiChatBots.reportChatBotPresence({ payload: { state: "offline" } }),
      ).pipe(Effect.map(outcome), Effect.withSpan("ChatBotRelay.reportOffline")),
      history: Effect.fn("ChatBotRelay.history")(function* (deliveryId, query) {
        const result = yield* call("history", (relay) =>
          relay.fwaiChatBots.readChatBotHistory({
            params: { deliveryId: ChatBotDeliveryId.make(deliveryId) },
            query: {
              ...(query.before === undefined ? {} : { before: query.before }),
              ...(query.limit === undefined ? {} : { limit: query.limit }),
            },
          }),
        );
        return result.type === "ok" ? { type: "ok", page: result.value } : result;
      }),
      group: Effect.fn("ChatBotRelay.group")(function* (deliveryId) {
        return yield* call("group", (relay) =>
          relay.fwaiChatBots.readChatBotGroup({
            params: { deliveryId: ChatBotDeliveryId.make(deliveryId) },
          }),
        );
      }),
      askPermissions: Effect.fn("ChatBotRelay.askPermissions")(function* (deliveryId, payload) {
        return yield* call("askPermissions", (relay) =>
          relay.fwaiChatBotPermissions.askChatBotPermissions({
            params: { deliveryId: ChatBotDeliveryId.make(deliveryId) },
            payload,
          }),
        );
      }),
      resolve: Effect.fn("ChatBotRelay.resolve")(function* (deliveryId, seqs) {
        return yield* call("resolve", (relay) =>
          relay.fwaiChatBots.resolveChatBotMessages({
            params: { deliveryId: ChatBotDeliveryId.make(deliveryId) },
            payload: { seqs },
          }),
        );
      }),
      attachment: Effect.fn("ChatBotRelay.attachment")(function* (deliveryId, attachmentId) {
        return yield* call("attachment", (relay) =>
          relay.fwaiChatBots.linkChatBotAttachment({
            params: { deliveryId: ChatBotDeliveryId.make(deliveryId), attachmentId },
          }),
        );
      }),
      download: Effect.fn("ChatBotRelay.download")(function* (url) {
        const connection = yield* readRelayConnection.pipe(
          Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
          Effect.orElseSucceed(() => null),
        );
        return connection === null ? null : yield* downloadAttachment(url, connection.url);
      }),
      putSchedule: Effect.fn("ChatBotRelay.putSchedule")(function* (botId, scheduleId, payload) {
        const result = yield* call("putSchedule", (relay) =>
          relay.fwaiChatBots.putChatBotSchedule({
            params: {
              botId: ChatBotId.make(botId),
              scheduleId: ChatBotScheduleId.make(scheduleId),
            },
            payload,
          }),
        );
        return result.type === "ok" ? { type: "ok", value: result.value.schedule } : result;
      }),
      dropSchedule: Effect.fn("ChatBotRelay.dropSchedule")(
        function* (botId, scheduleId, requestDeliveryId) {
          return outcome(
            yield* call("dropSchedule", (relay) =>
              relay.fwaiChatBots.dropChatBotSchedule({
                params: {
                  botId: ChatBotId.make(botId),
                  scheduleId: ChatBotScheduleId.make(scheduleId),
                },
                query:
                  requestDeliveryId === undefined
                    ? {}
                    : { requestDeliveryId: ChatBotDeliveryId.make(requestDeliveryId) },
              }),
            ),
          );
        },
      ),
      fireSchedule: Effect.fn("ChatBotRelay.fireSchedule")(
        function* (botId, scheduleId, fireKey, options) {
          return yield* call("fireSchedule", (relay) =>
            relay.fwaiChatBots.fireChatBotSchedule({
              params: {
                botId: ChatBotId.make(botId),
                scheduleId: ChatBotScheduleId.make(scheduleId),
              },
              payload: { fireKey, ...(options?.queue === true ? { queue: true } : {}) },
            }),
          );
        },
      ),
      register: Effect.fn("ChatBotRelay.register")(function* (payload) {
        const result = yield* call("register", (relay) =>
          relay.fwaiChatBots.registerChatBot({ payload }),
        );
        return result.type === "ok" ? { type: "ok", bot: result.value.bot } : result;
      }),
      addByBot: Effect.fn("ChatBotRelay.addByBot")(function* (deliveryId, payload) {
        const result = yield* call("addByBot", (relay) =>
          relay.fwaiChatBots.addChatBotByBot({
            params: { deliveryId: ChatBotDeliveryId.make(deliveryId) },
            payload,
          }),
        );
        return result.type === "ok" ? { type: "ok", bot: result.value.bot } : result;
      }),
    });
  }),
);
