import { useAtomValue } from "@effect/atom-react";
import type { MenuAction } from "@react-native-menu/menu";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useMemo } from "react";

import { openThreadShareSheet } from "../features/sharing/threadShareSheetState";
import { rootNavigationRef } from "../lib/rootNavigation";
import { useCanShareThread } from "../state/sharing";
import { canCopyThreadAtom } from "./threadCopy/threadCopyState";

/** "Share…" and "Copy to another environment…" in a thread row's menu. */
export function useFwaiThreadShareMenu(thread: {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
}) {
  const gt = useGT();
  const canShareThread = useCanShareThread(thread.environmentId);
  const canCopy = useAtomValue(canCopyThreadAtom(thread.environmentId));
  const items = useMemo<MenuAction[]>(
    () => [
      ...(canShareThread ? [{ id: "share", title: gt`Share…`, image: "person.2" }] : []),
      ...(canCopy
        ? [
            {
              id: "copy-to-environment",
              title: gt`Copy to another environment…`,
              image: "doc.on.doc",
            },
          ]
        : []),
    ],
    [canShareThread, canCopy, gt],
  );
  return items;
}

export function onFwaiThreadMenuEvent(
  event: string,
  thread: { readonly environmentId: EnvironmentId; readonly id: ThreadId },
) {
  if (event === "share") {
    openThreadShareSheet({ environmentId: thread.environmentId, threadId: thread.id });
  }
  if (event === "copy-to-environment" && rootNavigationRef.isReady()) {
    rootNavigationRef.navigate("ThreadCopy", {
      environmentId: String(thread.environmentId),
      threadId: String(thread.id),
    });
  }
}
