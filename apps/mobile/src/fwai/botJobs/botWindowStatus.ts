// fwai: what stands around the conversation in fwai Bot's window on the phone: only what the user has
// to act on, and one plain sentence when the Bot itself cannot work. Any other thread keeps it all.
import { useAtomValue } from "@effect/atom-react";
import {
  BOT_TROUBLE,
  type BotTrouble,
  botTrouble,
  limitCardShown,
  TRY_AGAIN,
} from "@t3tools/client-runtime/fwai/bot-jobs/botTrouble";
import { botWindowQueue } from "@t3tools/client-runtime/fwai/bot-jobs/botWindow";
import { JOB_COPY } from "@t3tools/client-runtime/fwai/bot-jobs/jobCopy";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef, ServerConfig } from "@t3tools/contracts";
import { useNavigation } from "@react-navigation/native";
import { Atom } from "effect/reactivity";
import { useMessages } from "gt-react-native";

import { openSettings } from "../../features/settings/settings-navigation";
import type { FloatingWorkingStatus } from "../../features/threads/floating-working-status";
import type { ThreadStatusLineModel } from "../../features/threads/thread-context-divider";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { environmentThreadDetails } from "../../state/threads";
import { clearThreadComposerError } from "../../state/thread-composer-error";
import { useIsBotJobsWindow } from "./botJobsState";
import { botWindow } from "./botWindowState";
import { useLasting } from "./useLasting";

/** Longer than an agent above has to answer the question first (`ANSWER_WITHIN_MS` on the server). */
const NO_CARD_AFTER_MS = 20_000;
const NO = Atom.make(false);
const NONE = Atom.make(null);

/** The Bot works at something no user asked for and has said nothing: no sign of it then. */
export const useBotWorksQuietly = (ref: ScopedThreadRef | null): boolean =>
  useAtomValue(ref === null ? NO : botWindow.quietAtom(ref));

export interface BotQueue {
  readonly queuedRuns: Parameters<typeof botWindowQueue>[0];
}
/** The queue as it shows: in the window, only the user's own messages. */
export function useBotQueue<W extends BotQueue>(ref: ScopedThreadRef, workflow: W | null) {
  const inWindow = useIsBotJobsWindow(ref);
  return inWindow && workflow !== null
    ? { ...workflow, queuedRuns: botWindowQueue(workflow.queuedRuns) }
    : workflow;
}

/** How many messages wait for their turn; in the window, how many of the user's own. */
export function useBotQueuedCount(ref: ScopedThreadRef | null, count: number): number {
  const inWindow = useIsBotJobsWindow(ref);
  const workflow = useAtomValue(
    inWindow && ref !== null ? environmentThreadDetails.queueWorkflowAtom(ref) : NONE,
  );
  return inWindow ? botWindowQueue(workflow?.queuedRuns ?? []).length : count;
}

/** Which floating lines the window keeps, and the one for a question without a card in plain words. */
function keptStatus(
  status: FloatingWorkingStatus | null,
  waiting: string,
): FloatingWorkingStatus | null {
  switch (status?.kind) {
    case "connection":
    case "goal":
      return status;
    case "stop":
      return status.unresponsive ? status : null;
    case "child-input":
      return { ...status, label: waiting };
    default:
      return null;
  }
}

export function useBotWindowStatus(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly thread: EnvironmentThreadShell;
  readonly providers: ServerConfig["providers"] | undefined;
  readonly working: boolean;
  readonly refused: string | null;
  readonly status: FloatingWorkingStatus | null;
  /** The line for something only the user can do, and the one for the thread's own state. */
  readonly lines: ReadonlyArray<ThreadStatusLineModel>;
  readonly onResume: (() => Promise<void>) | null;
  readonly onSend: (text: string) => Promise<unknown>;
}) {
  const { lines, status, thread, threadRef } = input;
  const m = useMessages();
  const navigation = useNavigation();
  const inWindow = useIsBotJobsWindow(threadRef);
  // With a card on its way the line would only flash before it.
  const cardless = useLasting(
    inWindow && status?.kind === "child-input" ? "child-input" : null,
    NO_CARD_AFTER_MS,
  );
  if (!inWindow || threadRef === null) {
    return { floatingStatus: status, statusLines: lines, composerError: input.refused };
  }
  const { runtime } = thread;
  const failed = runtime?.status === "failed";
  const trouble = botTrouble({
    provider: input.providers?.find(
      ({ instanceId }) => instanceId === thread.modelSelection.instanceId,
    ),
    working: input.working,
    failed,
    errorClass: runtime?.lastErrorClass,
    limitShown: limitCardShown(thread),
    refused: input.refused !== null,
  });
  const act = (kind: BotTrouble) => {
    if (kind === "not_taken") {
      clearThreadComposerError(scopedThreadKey(threadRef.environmentId, threadRef.threadId));
    } else if (kind === "signed_out" || kind === "unavailable") {
      openSettings(navigation, "SettingsProviderAccounts");
    } else void (input.onResume?.() ?? input.onSend(m(TRY_AGAIN)));
  };
  const troubleLine: ReadonlyArray<ThreadStatusLineModel> =
    trouble === null
      ? []
      : [
          {
            key: "bot-trouble",
            icon: "exclamationmark.circle",
            label: m(BOT_TROUBLE[trouble].text),
            action: {
              label: m(BOT_TROUBLE[trouble].action),
              accessibilityLabel: m(BOT_TROUBLE[trouble].action),
              disabled: false,
              onPress: () => act(trouble),
            },
          },
        ];
  return {
    floatingStatus:
      status?.kind === "child-input" && !cardless
        ? null
        : keptStatus(status, m(JOB_COPY.answerSome)),
    statusLines: [...lines.filter(({ key }) => key === "user-action"), ...troubleLine],
    composerError: null,
  };
}
