import * as Schema from "effect/Schema";

import { NonNegativeInt, ThreadId } from "../baseSchemas.ts";
import { relayMessageKey } from "./relayMessageKeys.ts";
import { defineRelayMessageType } from "./relayMessages.ts";
import {
  RelayThreadGrantStatus,
  RelayThreadGrantSyncRequest,
  RelayThreadShareClaim,
} from "./relayShares.ts";
import { THREAD_SHARE_LIMIT } from "./threadShare.ts";

// fwai: thread sharing on the message channel. The owner's computer sends each
// thread's grants; the relay answers with their status and the invite links accepted for them,
// as `PUT`/`GET /v1/environment/thread-grants` do on the old path.

export const SHARE_MESSAGES_FEATURE = "shareMessages";
/** Type prefix `relay.undelivered` notices are routed by. */
export const SHARE_MESSAGE_TYPE_PREFIX = "share.";
export const SHARE_REPORT_KEY = "share-report";
/**
 * Threads one report lists, so that many ASCII ids at their longest still fit the body limit;
 * the sender also leaves ids out until the body fits. Past either, list the most recently
 * changed: the relay's status for a thread left out only makes the computer send its grants again.
 */
export const SHARE_REPORT_THREADS_MAX = 450;

/** As wide as the relay's `thread_id` columns; delegated-task and provider thread ids pass 128. */
const SHARE_THREAD_ID_MAX_LENGTH = 512;
const ShareThreadId = ThreadId.check(Schema.isMaxLength(SHARE_THREAD_ID_MAX_LENGTH));

/** Key of `share.grants` and `share.status` for one thread. */
export const shareThreadKey = (threadId: string): string => relayMessageKey("share", [threadId]);

/** Computer → relay: every share the thread has now, `proposed` left out; none removes them. */
export const ShareGrantsBody = Schema.Struct({
  threadId: ShareThreadId,
  ...RelayThreadGrantSyncRequest.fields,
});
export type ShareGrantsBody = typeof ShareGrantsBody.Type;
export const ShareGrantsMessage = defineRelayMessageType({
  type: "share.grants",
  body: ShareGrantsBody,
  latest: true,
  feature: SHARE_MESSAGES_FEATURE,
});

/** Relay → owner's computer: the thread's whole current status, and accepts not yet recorded. */
export const ShareStatusBody = Schema.Struct({
  threadId: ShareThreadId,
  shares: Schema.Array(RelayThreadGrantStatus).check(Schema.isMaxLength(THREAD_SHARE_LIMIT)),
  /**
   * The oldest accepts not yet recorded. A multi-use link can gather more while the owner is
   * offline; the relay sends the rest once the computer records these.
   */
  claims: Schema.Array(RelayThreadShareClaim).check(Schema.isMaxLength(THREAD_SHARE_LIMIT)),
  /**
   * The version of the thread's grants the relay holds; absent before any versioned push.
   * Above the last one the computer sent: it sends the thread again above it.
   */
  version: Schema.optional(NonNegativeInt),
});
export type ShareStatusBody = typeof ShareStatusBody.Type;
export const ShareStatusMessage = defineRelayMessageType({
  type: "share.status",
  body: ShareStatusBody,
  latest: true,
  feature: SHARE_MESSAGES_FEATURE,
});

/** Computer → relay: the threads it has shares on, so the relay can name the ones it misses. */
export const ShareReportBody = Schema.Struct({
  threadIds: Schema.Array(ShareThreadId).check(Schema.isMaxLength(SHARE_REPORT_THREADS_MAX)),
});
export type ShareReportBody = typeof ShareReportBody.Type;
export const ShareReportMessage = defineRelayMessageType({
  type: "share.report",
  body: ShareReportBody,
  latest: true,
  feature: SHARE_MESSAGES_FEATURE,
});

export const SHARE_MESSAGES_FROM_ENVIRONMENT = [ShareGrantsMessage, ShareReportMessage] as const;
export const SHARE_MESSAGES_TO_ENVIRONMENT = [ShareStatusMessage] as const;
