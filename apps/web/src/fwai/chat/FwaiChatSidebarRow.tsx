import { msg, useMessages } from "gt-react";
import type { ReactNode } from "react";

import { useNowMinute } from "~/hooks/useNowMinute";
import type { MessageResolver } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { formatRelativeTime } from "~/timestampFormat";

function compactTimeLabel(timestamp: string, nowMs: number, resolve: MessageResolver) {
  const parts = formatRelativeTime(timestamp, nowMs, resolve);
  if (parts === null) return "";
  return parts.suffix === null ? resolve(msg({ context: "relative time" })`now`) : parts.value;
}

/** A compact time like the thread list's: "now", "5m", "3d". */
export function TimeLabel(props: { readonly timestamp: string }) {
  const nowMinute = useNowMinute();
  const m = useMessages();
  return compactTimeLabel(props.timestamp, Date.parse(`${nowMinute}:00.000Z`), m);
}

/** Shown where a row's time is, on hover or focus; always on touch screens. */
export const ROW_ACTION_CLASS =
  "absolute top-2 right-2 opacity-0 focus-visible:opacity-100 has-data-popup-open:opacity-100 data-popup-open:opacity-100 group-focus-within/chat-row:opacity-100 group-any-hover/chat-row:opacity-100 pointer-coarse:opacity-100";
export const ROW_TIME_CLASS =
  "shrink-0 text-xs text-secondary-label tabular-nums transition-opacity group-focus-within/chat-row:opacity-0 group-any-hover/chat-row:opacity-0 pointer-coarse:hidden";

/**
 * A row of the Messages side, laid out like a thread row: the avatar, then the title with its
 * time, then one line under it.
 */
export function ChatSidebarRowBody(props: {
  readonly avatar: ReactNode;
  readonly title: ReactNode;
  readonly strong?: boolean;
  readonly titleExtra?: ReactNode;
  readonly trailing?: ReactNode;
  readonly line?: ReactNode;
  readonly lineTrailing?: ReactNode;
}) {
  return (
    <>
      {props.avatar}
      <span className="min-w-0 flex-1">
        <span className="flex h-5 min-w-0 items-center gap-1.5">
          <span
            className={cn(
              "min-w-0 truncate text-sm text-sidebar-foreground",
              props.strong === true ? "font-semibold" : "font-normal",
            )}
          >
            {props.title}
          </span>
          {props.titleExtra}
          <span className="flex-1" />
          {props.trailing}
        </span>
        {props.line !== undefined && props.line !== null ? (
          <span className="flex h-4 min-w-0 items-center gap-1.5 text-xs text-secondary-label">
            <span className="min-w-0 flex-1 truncate">{props.line}</span>
            {props.lineTrailing}
          </span>
        ) : null}
      </span>
    </>
  );
}

export const ROW_LINK_CLASS =
  "flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
