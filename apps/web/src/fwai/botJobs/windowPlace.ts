// fwai: takes the user to where fwai Bot's window speaks of a job: the reply that asked about it,
// also in history that is not loaded yet, or the window's end.
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { MessageId, ScopedThreadRef } from "@t3tools/contracts";
import type { useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY } from "../../rightPanelLayout";
import { rightPanelHostRef, useRightPanelStore } from "../../rightPanelStore";
import { openSideChatReply } from "../chat/sideChatReply";

const ends = new Map<string, () => void>();

/** Lets a click elsewhere scroll this thread's timeline to its end. */
export function useThreadEnd(threadRef: ScopedThreadRef | null, scrollToEnd: () => void) {
  const threadKey = threadRef === null ? null : scopedThreadKey(threadRef);
  const toEnd = useStableCallback(scrollToEnd);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this timeline for clicks on fwai Bot's jobs
  useEffect(() => {
    if (threadKey === null) return;
    ends.set(threadKey, toEnd);
    return () => {
      if (ends.get(threadKey) === toEnd) ends.delete(threadKey);
    };
  }, [threadKey, toEnd]);
}

export function showInWindow(
  windowRef: ScopedThreadRef,
  messageId: MessageId | null,
  navigate: ReturnType<typeof useNavigate>,
  view: Window,
) {
  // Whatever covers the conversation makes way for it.
  const panels = useRightPanelStore.getState();
  panels.setMaximized(rightPanelHostRef(windowRef), false);
  panels.setThreadPanelOpen(windowRef, "popover", false);
  if (view.matchMedia(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY).matches) panels.close(windowRef);
  const toEnd = () => ends.get(scopedThreadKey(windowRef))?.();
  if (messageId === null) return toEnd();
  openSideChatReply(navigate, { ...windowRef, messageId, quote: false, hint: "", onMiss: toEnd });
}
