import type { EnvironmentId, RunId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";

import { LinkTaskReceivedRow } from "../components/chat/LinkGroupsControls";
export { SideChatRequestSource } from "./chat/SideChatRequestSource";
import {
  ColleagueAvatar,
  useColleagueName,
  useMessageColleagueId,
} from "../components/sharing/colleagues";

/** In a shared thread, a colleague's message is labelled with their name instead of "You" (#20). */
export function useFwaiMessageColleague(
  ctx: { readonly activeThreadEnvironmentId: EnvironmentId },
  message: { readonly authorAccountId?: string | undefined },
) {
  const id = useMessageColleagueId(ctx.activeThreadEnvironmentId, message.authorAccountId);
  const name = useColleagueName(id);
  return { id, name, label: id === null ? null : name };
}

export function FwaiColleagueAuthorLine(props: {
  readonly colleague: ReturnType<typeof useFwaiMessageColleague>;
  readonly message: { readonly guestName?: string | undefined };
}) {
  const { id, name } = props.colleague;
  if (id === null || props.message.guestName !== undefined) return null;
  return (
    <p aria-hidden className="me-1 flex items-center gap-1 text-2xs text-muted-foreground">
      <ColleagueAvatar userId={id} name={name} size="xs" />
      {name}
    </p>
  );
}

/** A message another linked thread sent (#21): shows the task it carries. */
export function FwaiLinkTaskReceived(props: {
  readonly message: { readonly senderThreadId?: unknown; readonly runId: RunId | null };
  readonly ctx: {
    readonly threadRef: ScopedThreadRef | null;
    readonly onOpenThread: (threadId: ThreadId) => void;
  };
}) {
  const { message } = props;
  const { threadRef } = props.ctx;
  if (message.senderThreadId === undefined || message.runId === null || threadRef === null) {
    return null;
  }
  return (
    <LinkTaskReceivedRow
      threadRef={threadRef}
      runId={message.runId}
      onOpenThread={props.ctx.onOpenThread}
    />
  );
}
