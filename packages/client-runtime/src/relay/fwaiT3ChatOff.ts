import type { RelayT3ChatLinkResponse } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";

import { type ManagedRelayClient, ManagedRelayRequestFailedError } from "./managedRelay.ts";

const T3_CHAT_OFF: RelayT3ChatLinkResponse = { available: false, link: null };

const notConfigured = (action: "start T3 Chat linking" | "unlink T3 Chat account") =>
  new ManagedRelayRequestFailedError({
    action,
    cause: new Error("T3 Chat linking is not configured in fwai."),
  });

/**
 * fwai: T3 Chat linking is upstream's paid-tunnel feature; fwai's relay never configures it. The
 * client answers locally, as the relay would without `t3Chat` settings, so nothing is requested.
 */
export const withFwaiT3ChatOff = (
  client: ManagedRelayClient["Service"],
): ManagedRelayClient["Service"] => ({
  ...client,
  getT3ChatLink: () => Effect.succeed(T3_CHAT_OFF),
  createT3ChatLinkRequest: () => Effect.fail(notConfigured("start T3 Chat linking")),
  unlinkT3Chat: () => Effect.fail(notConfigured("unlink T3 Chat account")),
});
