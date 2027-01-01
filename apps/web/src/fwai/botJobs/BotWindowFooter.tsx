// fwai: the end of the conversation in fwai Bot's window: what the user still has to do, their own
// waiting messages, and one plain sentence when the Bot itself cannot work.
import {
  BOT_TROUBLE,
  type BotTrouble,
  botTrouble,
  TRY_AGAIN,
} from "@t3tools/client-runtime/fwai/bot-jobs/botTrouble";
import { JOB_COPY } from "@t3tools/client-runtime/fwai/bot-jobs/jobCopy";
import type { ServerProvider } from "@t3tools/contracts";
import { useMessages } from "gt-react";
import { CircleAlertIcon } from "lucide-react";
import type { ReactNode } from "react";

import { ThreadNow, type ThreadNowItem } from "../../components/chat/ThreadNow";
import { InlineButton } from "../../components/ui/button";
import { useLasting } from "./useLasting";

export interface BotWindowEnd {
  /** Something only the user can do. */
  readonly attention: ThreadNowItem | null;
  /** The same, when it is a thread of the Bot's that asks and has no card. */
  readonly child: ThreadNowItem | null;
  readonly goal: ThreadNowItem | null;
  readonly queue: ReactNode;
  readonly trouble: Parameters<typeof botTrouble>[0] & {
    readonly provider: ServerProvider | null;
  };
  readonly canResume: boolean;
  readonly onResume: () => void;
  readonly onSend: (text: string, failure: string) => void;
  readonly onOpenProvider: (instanceId: ServerProvider["instanceId"]) => void;
  readonly onDismiss: () => void;
}

/** Longer than an agent above has to answer the question first (`ANSWER_WITHIN_MS` on the server). */
const NO_CARD_AFTER_MS = 20_000;

export function BotWindowFooter(props: BotWindowEnd) {
  const { attention, child, goal, queue } = props;
  const m = useMessages();
  const trouble = botTrouble(props.trouble);
  // With a card on its way the line would only flash before it.
  const isChild = attention !== null && attention === child;
  const cardless = useLasting(isChild ? attention.id : null, NO_CARD_AFTER_MS);
  const act = (kind: BotTrouble) => {
    const provider = props.trouble.provider;
    if (kind === "not_taken") props.onDismiss();
    else if (kind === "signed_out" || kind === "unavailable") {
      if (provider !== null) props.onOpenProvider(provider.instanceId);
    } else if (props.canResume) props.onResume();
    else props.onSend(m(TRY_AGAIN), m(BOT_TROUBLE.not_taken.text));
  };
  return (
    <>
      <ThreadNow
        attention={
          isChild ? (cardless ? { ...child!, title: m(JOB_COPY.answerSome) } : null) : attention
        }
        work={
          trouble === null
            ? null
            : {
                id: `bot-trouble:${trouble}`,
                icon: <CircleAlertIcon />,
                title: m(BOT_TROUBLE[trouble].text),
                actions: (
                  <InlineButton onClick={() => act(trouble)}>
                    {m(BOT_TROUBLE[trouble].action)}
                  </InlineButton>
                ),
              }
        }
        goal={goal}
      />
      {queue}
    </>
  );
}
