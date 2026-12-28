// fwai: what search results say about a thread; general mode names no pull request
// (dobig/fwai_code#829).
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ComponentProps } from "react";

import {
  resolveThreadLastVisitedAt,
  resolveThreadStatusPill,
} from "../../components/Sidebar.logic";
import {
  ThreadRowLeadingStatus as UpstreamThreadRowLeadingStatus,
  ThreadSearchPullRequestNumber as UpstreamThreadSearchPullRequestNumber,
  ThreadStatusLabel,
} from "../../components/ThreadStatusIndicators";
import type { SidebarThreadSummary } from "../../types";
import { useUiStateStore } from "../../uiStateStore";
import { useProfessionalMode } from "./professionalMode";

export function ThreadSearchPullRequestNumber(
  props: ComponentProps<typeof UpstreamThreadSearchPullRequestNumber>,
) {
  return useProfessionalMode() ? <UpstreamThreadSearchPullRequestNumber {...props} /> : null;
}

export function ThreadRowLeadingStatus({ thread }: { readonly thread: SidebarThreadSummary }) {
  return useProfessionalMode() ? (
    <UpstreamThreadRowLeadingStatus thread={thread} />
  ) : (
    <ThreadStatusOnly thread={thread} />
  );
}

function ThreadStatusOnly({ thread }: { readonly thread: SidebarThreadSummary }) {
  const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
  const visitedHere = useUiStateStore((state) => state.threadLastVisitedAtById[threadKey]);
  const lastVisitedAt = resolveThreadLastVisitedAt(thread.lastVisitedAt, visitedHere);
  const status = resolveThreadStatusPill({ thread: { ...thread, lastVisitedAt } });
  return status ? <ThreadStatusLabel status={status} /> : null;
}
