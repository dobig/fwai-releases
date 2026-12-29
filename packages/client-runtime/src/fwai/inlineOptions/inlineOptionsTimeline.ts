// fwai: the thread's messages as a reply's options read them, shared by web and mobile.
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { parseScopedThreadKey } from "../../environment/scoped.ts";
import type { ThreadQueueWorkflowState } from "../../state/threadWorkflows.ts";
import {
  inlineOptionsTimelineMessages,
  isUsersOwnInlineOptionsMessage,
  sameInlineOptionsTimeline,
  type InlineOptionsTimelineMessage,
} from "./inlineOptions.ts";

type TurnItemRows = Parameters<typeof inlineOptionsTimelineMessages>[0];

export interface InlineOptionsThreadSource {
  /** The rows without streamed assistant text: they change with the thread's structure. */
  readonly quietVisibleTurnItemsAtom: (ref: ScopedThreadRef) => Atom.Atom<TurnItemRows>;
  readonly visibleTurnItemsAtom: (ref: ScopedThreadRef) => Atom.Atom<TurnItemRows>;
  readonly queueWorkflowAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<Pick<ThreadQueueWorkflowState, "queuedRuns"> | null>;
}

const NO_TIMELINE = Atom.make<ReadonlyArray<InlineOptionsTimelineMessage>>([]);

/**
 * The thread's user and assistant messages, then the user's own queued ones, which have no row
 * until their run starts. It follows the structure, which a reply's finish changes and its
 * streamed text does not, and reads the finished replies' text from the full rows then. The
 * source is read on first use, so importing a caller never touches a partly mocked module.
 */
export function makeInlineOptionsTimelineAtom(threadSource: () => InlineOptionsThreadSource) {
  return Atom.family((threadKey: string) => {
    const ref = parseScopedThreadKey(threadKey);
    if (ref === null) return NO_TIMELINE;
    let previous: ReadonlyArray<InlineOptionsTimelineMessage> = [];
    return Atom.make((get) => {
      const source = threadSource();
      get(source.quietVisibleTurnItemsAtom(ref));
      const shown = inlineOptionsTimelineMessages(get.once(source.visibleTurnItemsAtom(ref)));
      const queued = (get(source.queueWorkflowAtom(ref))?.queuedRuns ?? []).flatMap(
        (queuedRun): ReadonlyArray<InlineOptionsTimelineMessage> =>
          queuedRun.message === undefined ||
          shown.some((message) => message.messageId === queuedRun.messageId)
            ? []
            : [
                {
                  role: "user",
                  messageId: queuedRun.messageId,
                  streaming: false,
                  text: queuedRun.message.text,
                  own: isUsersOwnInlineOptionsMessage(queuedRun.message),
                },
              ],
      );
      const next = queued.length === 0 ? shown : [...shown, ...queued];
      if (!sameInlineOptionsTimeline(previous, next)) previous = next;
      return previous;
    }).pipe(Atom.withLabel(`fwai-inline-options-shown-timeline:${threadKey}`));
  });
}
