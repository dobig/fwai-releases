// a scheduled task's earlier runs, opened from its card in the group timeline.
import {
  CHAT_COPY,
  type ChatScheduleCard,
  chatDayKey,
  chatScheduleRunCopy,
} from "@t3tools/client-runtime/state/chat";
import type { ChatConversationSummary, ChatMessage } from "@t3tools/contracts";
import { useMessages } from "gt-react";

import { Button } from "../../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../components/ui/dialog";
import { BotReplyRow } from "./FwaiChatBots";
import { ChatDayDivider } from "./FwaiChatMessageRow";

/**
 * The task's card runs, newest first, each in full. More come in as the timeline loads earlier
 * messages.
 */
export function ScheduleHistoryDialog(props: {
  readonly summary: ChatConversationSummary;
  readonly card: ChatScheduleCard<ChatMessage>;
  readonly messages: ReadonlyMap<number, ChatMessage>;
  readonly hasOlder: boolean;
  readonly loadingOlder: boolean;
  readonly onLoadOlder: () => void;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const { card } = props;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{card.scheduleName}</DialogTitle>
          <DialogDescription>{chatScheduleRunCopy.runCount(card.runs.length, m)}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col" data-chat-schedule-history={card.scheduleId}>
            {card.runs.map((run, index) => {
              const previous = card.runs[index - 1];
              const newDay =
                previous === undefined ||
                chatDayKey(previous.createdAt) !== chatDayKey(run.createdAt);
              return (
                <div key={run.seq} data-chat-history-run={run.seq}>
                  {newDay ? <ChatDayDivider at={run.createdAt} /> : null}
                  <BotReplyRow
                    summary={props.summary}
                    message={run}
                    messages={props.messages}
                    hideTrigger
                  />
                </div>
              );
            })}
            {props.hasOlder ? (
              <div className="flex justify-center pt-3">
                <Button
                  size="xs"
                  variant="ghost-muted"
                  disabled={props.loadingOlder}
                  onClick={props.onLoadOlder}
                >
                  {m(props.loadingOlder ? CHAT_COPY.loading : CHAT_COPY.loadEarlier)}
                </Button>
              </div>
            ) : null}
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
