import { useMessages } from "gt-react";
import { use, useEffect, useRef } from "react";

import { observeAssistantCitationSource } from "../../components/chat/AssistantCitationSource";
import type { MessagesTimelineRow } from "../../components/chat/MessagesTimeline.logic";
import { TimelineRowCtx } from "../../components/chat/timelineRowContext";
import { isSideChatReplyActivation } from "./sideChatReply";

/**
 * "Open" on a failed group request lands on the message the request put in its side chat: its
 * bubble takes the quote route's scroll and fading highlight, as an answer's text does.
 */
export function SideChatRequestSource(props: {
  readonly row: Extract<MessagesTimelineRow, { kind: "message" }>;
}) {
  const { citationRequest: request, listRef } = use(TimelineRowCtx);
  const m = useMessages();
  const markerRef = useRef<HTMLSpanElement>(null);
  const { id: rowId, message } = props.row;
  const landing =
    request !== null &&
    request.citation.messageId === message.id &&
    isSideChatReplyActivation(request.key);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes the request's bubble for the side chat opening's scroll and highlight, as AssistantCitationSource does for answers
  useEffect(() => {
    const bubble = markerRef.current?.parentElement?.querySelector<HTMLElement>(
      "[data-user-message-bubble]",
    );
    const list = listRef.current;
    if (!landing || request === null || !bubble || !list) return;
    return observeAssistantCitationSource({ root: bubble, itemKey: rowId, request, list }, m);
  }, [landing, listRef, m, request, rowId]);
  return landing ? <span ref={markerRef} hidden /> : null;
}
