import { type ChatExternalContext, chatOwnOrganization } from "@t3tools/client-runtime/state/chat";
import type { ChatConversationKind } from "@t3tools/contracts";
import { useEffect } from "react";

import { getFwaiOrganizationDirectory } from "~/fwaiAccount/session";
import {
  useOrganizationDirectory,
  useOrganizationState,
} from "../../components/sharing/colleagues";

/** The signed-in account's organization store, for refusals handled outside render. */
export function chatOrganizationStore() {
  return getFwaiOrganizationDirectory()?.organization ?? null;
}

/**
 * What chat copy needs to say whose organization refused a conversation outside it. While
 * `refused` (an `external_not_allowed` is on screen) the organization is read again once, since
 * its switch may have changed since it was cached.
 */
export function useChatExternalContext(
  kind: ChatConversationKind | undefined,
  refused: boolean,
): ChatExternalContext {
  const organization = useOrganizationState();
  const store = useOrganizationDirectory()?.organization ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the cached organization switch may predate this refusal; read it again so the copy names the right side
  useEffect(() => {
    if (refused) void store?.load({ force: true });
  }, [refused, store]);
  return { kind, ownOrganization: chatOwnOrganization(organization) };
}
