// fwai: a list on the card of fwai Bot's window, a few rows at first and the rest in place.
import { JOB_COPY, jobText } from "@t3tools/client-runtime/fwai/bot-jobs/jobCopy";
import { useMessages } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import type { ReactNode } from "react";

import { ThreadDetailsControl } from "../../components/chat/ThreadDetailsControl";
import { ScrollArea } from "../../components/ui/scroll-area";

/** As many rows as `max-h-64` holds; more of them scroll inside their own block. */
const ROWS_IN_VIEW = 8;
const NEAR_END_PX = 200;

export function CardList({
  rows,
  onNearEnd,
  children,
}: {
  /** How many lines `children` draws. */
  readonly rows: number;
  readonly onNearEnd?: () => void;
  readonly children: ReactNode;
}) {
  const scrolls = rows > ROWS_IN_VIEW;
  return (
    <ScrollArea
      data-card-list={scrolls ? "scrolls" : "whole"}
      className="h-auto max-h-64"
      scrollFade={scrolls}
      // Only a block that scrolls keeps the wheel from the card around it.
      chainVerticalScroll={!scrolls}
      onScrollCapture={({ target }) => {
        if (!(target instanceof Element)) return;
        const left = target.scrollHeight - target.scrollTop - target.clientHeight;
        if (left < NEAR_END_PX) onNearEnd?.();
      }}
    >
      <ul className="m-0 list-none p-0">{children}</ul>
    </ScrollArea>
  );
}

/** `More`, and `Less` once everything is listed; how many more is for those who cannot see. */
export function MoreButton({
  expanded,
  remaining,
  onToggle,
}: {
  readonly expanded: boolean;
  readonly remaining: number;
  readonly onToggle: () => void;
}) {
  const m = useMessages();
  const Icon = expanded ? ChevronUpIcon : ChevronDownIcon;
  const label = m(expanded ? JOB_COPY.less : JOB_COPY.more);
  return (
    <ThreadDetailsControl
      variant="ghost"
      size="sm"
      tone="muted"
      aria-expanded={expanded}
      aria-label={expanded ? label : `${label}, ${m(jobText.more(remaining))}`}
      onClick={onToggle}
      className="w-full active:scale-100"
    >
      <Icon aria-hidden className="size-4 shrink-0" />
      {label}
    </ThreadDetailsControl>
  );
}
