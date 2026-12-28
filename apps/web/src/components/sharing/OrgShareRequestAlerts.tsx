import { UNKNOWN_COLLEAGUE_NAME } from "@t3tools/client-runtime/sharing/colleagues";
import type { RelayOrgShareRequest } from "@t3tools/contracts/relay";
import type { AnyRouter } from "@tanstack/react-router";
import type { AtomRegistry } from "effect/reactivity";
import { getMessages, msg } from "gt-react";
import { UsersIcon } from "lucide-react";

import { getFwaiOrganizationDirectory } from "../../fwaiAccount/session";
import { getClientSettings } from "../../hooks/useSettings";
import type { MessageResolver } from "../../i18n/messages";
import { sharedThreads } from "../../state/sharing";
import { FWAI_SHARING_SETTINGS_PATH } from "../settings/fwai/settingsSections";
import { SETTINGS_SEARCH_ITEMS } from "../settings/settingsSearch";
import { toastManager } from "../ui/toast";

const describe = (
  name: string | null | undefined,
  request: RelayOrgShareRequest,
  m: MessageResolver,
) =>
  m(
    msg`${{ name: name ?? m(UNKNOWN_COLLEAGUE_NAME) }} wants to share "${{
      thread: request.title || m(msg("Untitled thread")),
    }}" with the whole organization`,
  );

/**
 * An in-app toast for each whole-organization share request that reaches an org owner while the
 * app is open. The runtime announces a request once; requests already waiting only count.
 */
export function startOrgShareRequestAlerts(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
): () => void {
  const pendingNames = new Set<() => void>();
  const target = SETTINGS_SEARCH_ITEMS.find((item) => item.id === "org-share-requests")!.id;

  let stopped = false;
  const present = async (request: RelayOrgShareRequest) => {
    const m = await getMessages();
    if (stopped) return;
    const usernames = getFwaiOrganizationDirectory()?.usernames;
    const name = usernames?.get(request.ownerSub);
    const toastId = toastManager.add({
      type: "info",
      title: m(msg("Share request")),
      description: describe(name, request, m),
      data: {
        hideCopyButton: true,
        leadingIcon: <UsersIcon aria-hidden className="size-4 text-info-foreground" />,
      },
      actionProps: {
        children: m(msg("Review")),
        onClick: () => {
          toastManager.close(toastId);
          void router.navigate({
            to: FWAI_SHARING_SETTINGS_PATH,
            hash: target,
            hashScrollIntoView: false,
            state: { settingsTargetHighlight: true },
          });
        },
      },
    });
    if (usernames === undefined || name !== undefined) return;
    // Names usually resolve within a lookup; the toast picks it up when it does.
    const unsubscribe = usernames.subscribe(() => {
      const resolved = usernames.get(request.ownerSub);
      if (resolved === undefined) return;
      unsubscribe();
      pendingNames.delete(unsubscribe);
      toastManager.update(toastId, {
        description: describe(resolved, request, m),
      });
    });
    pendingNames.add(unsubscribe);
    usernames.request([request.ownerSub]);
  };

  let previous: unknown = null;
  const unsubscribe = registry.subscribe(
    sharedThreads.orgShareRequestsValueAtom,
    (state) => {
      if (state === previous) return;
      previous = state;
      if (!getClientSettings().inAppNotificationsEnabled) return;
      if (router.state.location.pathname === FWAI_SHARING_SETTINGS_PATH) return;
      for (const request of state.arrived) void present(request);
    },
    { immediate: true },
  );
  return () => {
    stopped = true;
    unsubscribe();
    for (const stop of pendingNames) stop();
    pendingNames.clear();
  };
}
