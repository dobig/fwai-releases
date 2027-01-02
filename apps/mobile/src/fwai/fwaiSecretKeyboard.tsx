import { useIsFocused } from "@react-navigation/native";
import { useCallback, useEffect } from "react";
import {
  useKeyboardHandler,
  useReanimatedKeyboardAnimation,
  type KeyboardStickyViewProps,
} from "react-native-keyboard-controller";
import Reanimated, {
  interpolate,
  makeMutable,
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  type SharedValue,
} from "react-native-reanimated";

import { connectSecretFieldEvents } from "./fwaiSecretFieldProps";
import {
  nextSecretKeyboardHold,
  SECRET_KEYBOARD_IDLE,
  secretFeedFreezeStep,
  type SecretKeyboardEvent,
} from "./fwaiSecretKeyboardHold";

// Every focus is a new value, so a field focused again after the keyboard closed is seen.
const secretFieldFocus = makeMutable({ focused: false, count: 0 });
const feedDragging = makeMutable(false);
const keyboardHold = makeMutable(SECRET_KEYBOARD_IDLE);

connectSecretFieldEvents({
  focus: (focused) =>
    secretFieldFocus.set(({ count }) => ({ focused, count: focused ? count + 1 : count })),
  feedDrag: (dragging) => feedDragging.set(dragging),
});

function applyHold(event: SecretKeyboardEvent) {
  "worklet";
  keyboardHold.value = nextSecretKeyboardHold(keyboardHold.value, event);
}

interface KeyboardScrollToEnd<Options> {
  readonly freeze: SharedValue<boolean>;
  readonly scrollMessageToEnd: (options: Options) => Promise<void>;
}

/**
 * Freezes the thread feed while a focused secret field holds the keyboard height. The feed's
 * `freeze` also belongs to the send flow: while it scrolls the hold leaves `freeze` alone, and
 * the hold only clears a freeze it set.
 */
export function useSecretKeyboardHold<Options>(
  scroll: KeyboardScrollToEnd<Options>,
): KeyboardScrollToEnd<Options> {
  const { freeze, scrollMessageToEnd } = scroll;
  const screenFocused = useIsFocused();
  const { height, progress } = useReanimatedKeyboardAnimation();
  const ownsFreeze = useSharedValue(false);
  const scrolling = useSharedValue(0);

  useKeyboardHandler(
    {
      onStart: (event) => {
        "worklet";
        applyHold({ type: "start", height: event.height });
      },
      onInteractive: (event) => {
        "worklet";
        applyHold({ type: "interactive", height: event.height });
      },
      onEnd: (event) => {
        "worklet";
        applyHold({ type: "end", height: event.height });
      },
    },
    [],
  );
  useAnimatedReaction(
    () => ({ ...secretFieldFocus.value, dragging: feedDragging.value }),
    (current, previous) => {
      const keyboardHeight = progress.value === 1 ? -height.value : 0;
      if (current.focused !== previous?.focused || current.count !== previous.count) {
        applyHold({ type: "focus", focused: current.focused, keyboardHeight });
      }
      if (current.dragging !== previous?.dragging) {
        applyHold({ type: "drag", dragging: current.dragging, keyboardHeight });
      }
    },
  );
  useAnimatedReaction(
    () => ({
      hold: screenFocused && keyboardHold.value.heldHeight !== null,
      frozen: freeze.value,
      scrolling: scrolling.value > 0,
    }),
    (current) => {
      const step = secretFeedFreezeStep({ ...current, ownsFreeze: ownsFreeze.value });
      ownsFreeze.value = step.ownsFreeze;
      if (step.setFreeze !== null) freeze.set(step.setFreeze);
    },
    [screenFocused],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a feed unmounted mid-drag never reports the drag's end to the global drag flag
  useEffect(() => () => feedDragging.set(false), []);

  const heldScrollMessageToEnd = useCallback(
    (options: Options) => {
      scrolling.set((count) => count + 1);
      return scrollMessageToEnd(options).finally(() => scrolling.set((count) => count - 1));
    },
    [scrollMessageToEnd, scrolling],
  );
  return { freeze, scrollMessageToEnd: heldScrollMessageToEnd };
}

/** KeyboardStickyView that stays at the held keyboard height while a secret field holds it. */
export function KeyboardStickyView({
  children,
  offset: { closed = 0, opened = 0 } = {},
  style,
  enabled = true,
  ...props
}: KeyboardStickyViewProps) {
  const { height, progress } = useReanimatedKeyboardAnimation();
  const screenFocused = useIsFocused();
  const stickyStyle = useAnimatedStyle(() => {
    const held = screenFocused ? keyboardHold.value.heldHeight : null;
    const translation = held === null ? height.value : -held;
    const offset = held === null ? interpolate(progress.value, [0, 1], [closed, opened]) : opened;
    return { transform: [{ translateY: enabled ? translation + offset : closed }] };
  }, [closed, opened, enabled, screenFocused]);
  return (
    <Reanimated.View style={[style, stickyStyle]} {...props}>
      {children}
    </Reanimated.View>
  );
}
