import { resolveThreadAlertKinds } from "@t3tools/client-runtime/fwai/thread-alert-kinds";
import type { ClientSettings, NotificationMode } from "@t3tools/contracts/settings";

import type { ThreadNotificationKind } from "../../components/ThreadNotificationCoordinator.logic";

/**
 * The sound and system notification mode for one thread alert. Only when needed silences finished
 * turns; in-app toasts have their own setting and are not affected.
 */
export function threadAlertMode(
  settings: Pick<ClientSettings, "notificationMode" | "notificationsOnlyWhenNeeded">,
  kind: ThreadNotificationKind,
): NotificationMode {
  if (kind === "completion") {
    const { notifyOnCompletion } = resolveThreadAlertKinds(settings.notificationsOnlyWhenNeeded);
    if (!notifyOnCompletion) return "off";
  }
  return settings.notificationMode;
}
