import type { ChatConversationSummary } from "@t3tools/contracts";

// fwai: how chat summaries from reads, events and the local store merge; shared by the engine
// (chatConversations.ts) and the store's transactions (fwaiChatStore.ts).

/**
 * Reads and events alike: names, members, mute, hidden and the first readable seq come from the
 * newer meta revision (incoming on a tie); seq, reads and preview from whichever saw further, so
 * a slower answer never rolls either back. Nothing before the first readable seq shows.
 */
export function mergeChatSummary(
  existing: ChatConversationSummary | undefined,
  incoming: ChatConversationSummary,
): ChatConversationSummary {
  if (existing === undefined) return trimToReadable(incoming);
  const metaFrom =
    (incoming.metaRevision ?? 0) >= (existing.metaRevision ?? 0) ? incoming : existing;
  const progress = mergeChatSummaryProgress(existing, incoming);
  const meta = chatSummaryMeta(metaFrom);
  if (
    progress === existing &&
    (metaFrom === existing || sameMeta(meta, chatSummaryMeta(existing))) &&
    (incoming.retainedFrom ?? 0) <= (existing.retainedFrom ?? 0)
  ) {
    return existing;
  }
  // Permissions are meta: only the winning meta's list stands, even when it has none.
  const { permissions: _progressPermissions, ...progressOnly } = progress;
  return trimToReadable(keepRetained(existing, { ...progressOnly, ...meta }));
}

/**
 * The relay moves `retainedFrom` without touching seq or revision, so whichever summary wins the
 * merge, the furthest `retainedFrom` seen stays (never below the first readable seq).
 */
function keepRetained(
  existing: ChatConversationSummary,
  merged: ChatConversationSummary,
): ChatConversationSummary {
  const known = Math.max(existing.retainedFrom ?? 0, merged.retainedFrom ?? 0);
  if (known === 0) return merged;
  const retainedFrom = Math.max(known, merged.readableFrom ?? 0);
  return merged.retainedFrom === retainedFrom ? merged : { ...merged, retainedFrom };
}

/** What meta revisions version: everything but the conversation's progress. */
function chatSummaryMeta(summary: ChatConversationSummary) {
  return {
    kind: summary.kind,
    title: summary.title,
    muted: summary.muted,
    state: summary.state,
    members: summary.members,
    canSend: summary.canSend,
    readonlyReason: summary.readonlyReason,
    hidden: summary.hidden ?? false,
    ...(summary.readableFrom === undefined ? {} : { readableFrom: summary.readableFrom }),
    ...(summary.metaRevision === undefined ? {} : { metaRevision: summary.metaRevision }),
    ...(summary.permissions === undefined ? {} : { permissions: summary.permissions }),
  };
}

function sameMeta(a: ReturnType<typeof chatSummaryMeta>, b: ReturnType<typeof chatSummaryMeta>) {
  return (
    (Object.keys(a) as Array<keyof typeof a>).every((key) =>
      key === "members" || key === "permissions"
        ? JSON.stringify(a[key]) === JSON.stringify(b[key])
        : a[key] === b[key],
    ) && Object.keys(a).length === Object.keys(b).length
  );
}

/** Nothing before the first readable seq: no preview from before it, no unread from before it. */
function trimToReadable(summary: ChatConversationSummary): ChatConversationSummary {
  const from = summary.readableFrom ?? 0;
  const lastMessage =
    summary.lastMessage !== null && summary.lastMessage.seq < from ? null : summary.lastMessage;
  const unreadCount = Math.min(summary.unreadCount, chatUnreadCount(summary));
  return lastMessage === summary.lastMessage && unreadCount === summary.unreadCount
    ? summary
    : { ...summary, lastMessage, unreadCount };
}

/** Unread as the relay counts it: after the read position and the first readable seq. */
export function chatUnreadCount(
  summary: Pick<ChatConversationSummary, "seq" | "lastReadSeq" | "readableFrom" | "retainedFrom">,
): number {
  return Math.max(
    0,
    summary.seq -
      Math.max(
        summary.lastReadSeq,
        (summary.readableFrom ?? 1) - 1,
        (summary.retainedFrom ?? 1) - 1,
      ),
  );
}

function mergeChatSummaryProgress(
  existing: ChatConversationSummary,
  incoming: ChatConversationSummary,
): ChatConversationSummary {
  if (incoming.seq < existing.seq) return existing;
  // Read before an edit or recall this device already saw: its preview is older.
  if (incoming.seq === existing.seq && (incoming.revision ?? 0) < (existing.revision ?? 0)) {
    return existing;
  }
  const keepPreview = incoming.lastMessage === null && incoming.seq === existing.seq;
  const lastMessage = keepPreview ? existing.lastMessage : incoming.lastMessage;
  // A kept preview (one this device read itself, plan §2.6) keeps the time the list sorts by.
  const updatedAt =
    keepPreview && existing.updatedAt > incoming.updatedAt
      ? existing.updatedAt
      : incoming.updatedAt;
  if (incoming.lastReadSeq >= existing.lastReadSeq) return { ...incoming, lastMessage, updatedAt };
  return {
    ...incoming,
    lastMessage,
    updatedAt,
    lastReadSeq: existing.lastReadSeq,
    unreadCount: Math.max(0, Math.min(incoming.unreadCount, incoming.seq - existing.lastReadSeq)),
  };
}
