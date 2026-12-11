import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import type { PointerEvent as ReactPointerEvent, ReactNode } from "react";

import type { SidebarDropVerb } from "../components/Sidebar.logic";
import type { SidebarSweepAction } from "../components/sidebar/SidebarThreadRow";
import {
  SIDEBAR_SWIPE_ACTION_WIDTH,
  useSidebarRowSwipe,
} from "../components/sidebar/sidebarRowSwipe";
import { cn } from "../lib/utils";
import { useEnvironmentScope } from "../state/session";

/** Sweeping a sidebar row left settles, unsettles or wakes it, as on mobile. */
export function useFwaiRowSwipe(
  props: {
    readonly variant: "card" | "slim" | "folder" | "folder-multiline" | "outline";
    readonly variantAction: SidebarSweepAction;
    readonly settlementSupported: boolean;
    readonly snoozeSupported: boolean;
    readonly sortable?: { readonly isDragging: boolean } | undefined;
    readonly onSettle: (threadRef: ScopedThreadRef) => void;
    readonly onUnsettle: (threadRef: ScopedThreadRef) => void;
    readonly onUnsnooze: (threadRef: ScopedThreadRef) => void;
  },
  threadRef: ScopedThreadRef,
  isRenaming: boolean,
  verbBadge: Record<SidebarDropVerb, ReactNode>,
) {
  const { variantAction } = props;
  const canOperateThread = useEnvironmentScope(
    threadRef.environmentId,
    AuthOrchestrationOperateScope,
  );
  const supported =
    variantAction === "unsnooze" ? props.snoozeSupported : props.settlementSupported;
  const { bindRow, bindAction, rowHandlers, onActionClick } = useSidebarRowSwipe({
    enabled: supported && canOperateThread && !isRenaming && !props.sortable?.isDragging,
    onCommit: () =>
      variantAction === "settle"
        ? props.onSettle(threadRef)
        : variantAction === "unsettle"
          ? props.onUnsettle(threadRef)
          : props.onUnsnooze(threadRef),
  });
  const action = supported ? (
    <button
      ref={bindAction}
      type="button"
      tabIndex={-1}
      onClick={onActionClick}
      style={{ visibility: "hidden", width: SIDEBAR_SWIPE_ACTION_WIDTH }}
      className={cn(
        "absolute right-0 inline-flex cursor-pointer items-center justify-center gap-1 overflow-hidden rounded-md bg-primary text-xs font-medium whitespace-nowrap text-primary-foreground",
        props.variant === "card" ? "inset-y-0.5" : "inset-y-0",
      )}
    >
      {verbBadge[variantAction === "unsnooze" ? "wake" : variantAction]}
    </button>
  ) : null;
  return {
    bindRow,
    rowHandlers,
    action,
    /** The swipe and upstream's intent prefetch both start on pointer down. */
    pointerDown:
      (prefetch: (() => void) | undefined) => (event: ReactPointerEvent<HTMLElement>) => {
        rowHandlers.onPointerDown(event);
        prefetch?.();
      },
  };
}
