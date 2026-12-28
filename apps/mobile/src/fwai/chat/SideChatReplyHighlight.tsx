import { threadFeedEntryMatchesSource } from "@t3tools/client-runtime/work-log/thread-feed";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useEffect, useSyncExternalStore } from "react";
import Animated, {
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withSequence,
  withTiming,
} from "react-native-reanimated";

import { scopedThreadKey } from "../../lib/scopedEntities";
import {
  setSideChatReplyHighlighted,
  sideChatReplyHighlighted,
  type SideChatReplyHighlightTarget,
  subscribeSideChatReplyHighlight,
} from "./sideChatReply";

export { stopSideChatReplyJump } from "./sideChatReply";

// fwai: a short highlight over the message a thread's message jump landed on, fading once.

const HIGHLIGHT_IN_MS = 220;
const HIGHLIGHT_HOLD_MS = 1400;
const HIGHLIGHT_OUT_MS = 450;

/** For a feed row: a tint over the message a jump landed on, fading out once. */
export function SideChatReplyHighlight(props: {
  readonly feed: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
  readonly entry: { readonly type: string; readonly id: string };
}) {
  const threadKey = scopedThreadKey(props.feed.environmentId, props.feed.threadId);
  const target = useSyncExternalStore(subscribeSideChatReplyHighlight, sideChatReplyHighlighted);
  const shown =
    target !== null &&
    target.threadKey === threadKey &&
    threadFeedEntryMatchesSource(props.entry, target.messageId);
  return shown ? <HighlightTint key={target.seq} target={target} /> : null;
}

function HighlightTint(props: { readonly target: SideChatReplyHighlightTarget }) {
  const { target } = props;
  const opacity = useSharedValue(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs the one fade of a landed jump's highlight, then lets it go
  useEffect(() => {
    const timing = { easing: Easing.out(Easing.quad), reduceMotion: ReduceMotion.System };
    opacity.value = withSequence(
      withTiming(1, { duration: HIGHLIGHT_IN_MS, ...timing }),
      withDelay(HIGHLIGHT_HOLD_MS, withTiming(0, { duration: HIGHLIGHT_OUT_MS, ...timing })),
    );
    const done = setTimeout(
      () => {
        if (sideChatReplyHighlighted() === target) setSideChatReplyHighlighted(null);
      },
      HIGHLIGHT_IN_MS + HIGHLIGHT_HOLD_MS + HIGHLIGHT_OUT_MS,
    );
    return () => clearTimeout(done);
  }, [opacity, target]);
  const style = useAnimatedStyle(() => ({ opacity: opacity.value }));
  return (
    <Animated.View
      pointerEvents="none"
      className="absolute inset-0 rounded-xl bg-primary/10"
      style={style}
    />
  );
}
