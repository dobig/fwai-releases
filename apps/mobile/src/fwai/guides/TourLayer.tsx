// fwai: the tour over the phone's app: dark but for what the step speaks of, with a bubble by it. On
// iOS it has a window of its own, for the workbench's sheets lie over everything else.
import { type Msg, useMessages } from "gt-react-native";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";
import {
  AccessibilityInfo,
  findNodeHandle,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View,
  type ViewInstance,
} from "react-native";
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { FullWindowOverlay } from "react-native-screens";

import { AppText as Text } from "../../components/ui/AppText";
import { useSoftKeyboardShowing } from "../../features/keyboard/useSoftKeyboardShowing";
import { bubbleTop, type TourPlace } from "./tourPlace";
import type { Box, TourStepId } from "./tourSpots";

const GUTTER = 16;
const WIDEST = 400;
/** Reaches every corner from any spot; a much larger layer is not drawn at all on iOS. */
const DARK = 1200;
const LOOK_MS = 120;
/** How long what a step speaks of may be away before it is brought, and before the step does without. */
const BRING_MS = 600;
const LOST_MS = 3000;

export interface TourStep {
  readonly id: TourStepId;
  readonly title: string | Msg;
  readonly text?: string | Msg;
  /** Where what it lights up is now; null while that is not on screen. */
  readonly look?: () => Promise<TourPlace | null>;
  readonly radius?: number;
  /** The user goes on by pressing it. */
  readonly press?: () => void;
  /** Works meanwhile, for whoever wants to try it. */
  readonly free?: boolean;
  /** Brings what is lit up on screen unless it is on its way; asked until it is there. */
  readonly bring?: () => void;
}

interface Placed extends TourPlace {
  readonly step: TourStepId;
}

export function TourLayer(props: {
  readonly step: TourStep;
  readonly shown: boolean;
  readonly onEscape: () => void;
  /** Over the words. */
  readonly picture?: ReactNode;
  /** `lost`: what the step has the user press is nowhere, so it needs another way on. */
  readonly renderFooter: (lost: boolean) => ReactNode;
}) {
  const { onEscape, picture, shown, step } = props;
  const m = useMessages();
  const window = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const reducedMotion = useReducedMotion();
  const typing = useSoftKeyboardShowing();
  const [height, setHeight] = useState(0);
  const [found, setFound] = useState<Placed | null>(null);
  const title = useRef<ViewInstance>(null);

  const look = useEffectEvent(() => step.look?.() ?? Promise.resolve({ spot: null }));
  const bring = useEffectEvent(() => step.bring?.());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows where the app has what the step speaks of: sheets slide in, lists scroll and the screen turns, and none of them says so
  useEffect(() => {
    if (!shown) return;
    let seenAt = Date.now();
    let over = false;
    let last = "";
    let timer: ReturnType<typeof setTimeout>;
    const next = async () => {
      const place = await look();
      if (over) return;
      const now = Date.now();
      if (place !== null) seenAt = now;
      else if (now - seenAt > BRING_MS) bring();
      const at = place ?? (now - seenAt > LOST_MS ? { spot: null } : null);
      const key = JSON.stringify(at);
      if (at !== null && key !== last) {
        last = key;
        setFound({ ...at, step: step.id });
      }
      timer = setTimeout(() => void next(), LOOK_MS);
    };
    void next();
    return () => {
      over = true;
      clearTimeout(timer);
    };
  }, [shown, step.id]);

  const placed = found?.step === step.id;
  const visible = shown && placed && height > 0 && !typing;
  const atStep = visible ? step.id : null;
  const lost = placed && step.look !== undefined && found.spot === null;
  const spot: Box = found?.spot ?? {
    x: window.width / 2,
    y: window.height / 2,
    width: 0,
    height: 0,
  };
  const radius = found?.spot == null ? 0 : (step.radius ?? 14);
  const top = bubbleTop({
    place: found ?? { spot: null },
    press: step.press !== undefined,
    height,
    safe: { top: insets.top, bottom: window.height - insets.bottom },
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves the screen reader to the step's title, where a dialog begins
  useEffect(() => {
    const node = atStep === null ? null : findNodeHandle(title.current);
    if (typeof node === "number") AccessibilityInfo.setAccessibilityFocus(node);
  }, [atStep]);

  const x = useSharedValue(spot.x);
  const y = useSharedValue(spot.y);
  const wide = useSharedValue(spot.width);
  const high = useSharedValue(spot.height);
  const round = useSharedValue(radius);
  const seen = useSharedValue(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- slides the light to the next thing on the UI thread
  useEffect(() => {
    const timing = { duration: reducedMotion ? 0 : 240 };
    x.set(withTiming(spot.x, timing));
    y.set(withTiming(spot.y, timing));
    wide.set(withTiming(spot.width, timing));
    high.set(withTiming(spot.height, timing));
    round.set(withTiming(radius, timing));
  }, [
    high,
    radius,
    reducedMotion,
    round,

    spot.height,
    spot.width,
    spot.x,
    spot.y,
    wide,
    x,
    y,
  ]);
  // Gone at once: its words are the next step's already, and its place still the last one's.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fades the bubble in on the UI thread
  useEffect(() => {
    seen.set(visible && !reducedMotion ? withTiming(1, { duration: 160 }) : visible ? 1 : 0);
  }, [reducedMotion, seen, visible]);
  // A border round the light: one view that needs no mask, with a hole of any size.
  const darkStyle = useAnimatedStyle(() => ({
    left: x.get() - DARK,
    top: y.get() - DARK,
    width: wide.get() + 2 * DARK,
    height: high.get() + 2 * DARK,
    borderWidth: DARK,
    borderRadius: round.get() + DARK,
  }));
  const bubbleStyle = useAnimatedStyle(() => ({ opacity: seen.get() }));

  const open = placed && found.spot !== null ? found.spot : null;
  const width = Math.min(WIDEST, window.width - insets.left - insets.right - 2 * GUTTER);
  const layer = (
    <View
      className="absolute inset-0"
      pointerEvents={shown ? "box-none" : "none"}
      accessibilityViewIsModal={shown && step.free !== true}
      accessibilityElementsHidden={!shown}
      importantForAccessibility={shown ? "yes" : "no-hide-descendants"}
      onAccessibilityEscape={onEscape}
      style={shown ? undefined : styles.hidden}
      testID="fwai-tour"
    >
      <Animated.View
        pointerEvents="none"
        className="absolute border-black/55"
        style={darkStyle}
        importantForAccessibility="no"
      />
      {step.free === true && open !== null ? (
        <Around box={open} window={window} />
      ) : (
        <View className="absolute inset-0" />
      )}
      {step.press === undefined || open === null ? null : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={m(step.title)}
          testID="fwai-tour-press"
          onPress={step.press}
          className="absolute border-2 border-primary active:bg-primary/15"
          style={{
            left: open.x,
            top: open.y,
            width: open.width,
            height: open.height,
            borderRadius: radius,
          }}
        />
      )}
      <Animated.View
        role="dialog"
        aria-label={m(step.title)}
        accessible={false}
        pointerEvents={visible ? "auto" : "none"}
        accessibilityElementsHidden={!visible}
        importantForAccessibility={visible ? "yes" : "no-hide-descendants"}
        className="absolute rounded-3xl border border-border bg-card shadow-xl"
        onLayout={({ nativeEvent }) => setHeight(nativeEvent.layout.height)}
        style={[
          {
            top,
            left: insets.left + (window.width - insets.left - insets.right - width) / 2,
            width,
            maxHeight: window.height - insets.top - insets.bottom - 2 * GUTTER,
          },
          bubbleStyle,
        ]}
      >
        {picture === undefined ? null : (
          <View className="overflow-hidden rounded-t-3xl">{picture}</View>
        )}
        <ScrollView className="shrink grow-0" bounces={false}>
          <View className="gap-1 px-5 pt-4.5">
            <View
              ref={title}
              accessible
              accessibilityRole="header"
              accessibilityLabel={m(step.title)}
            >
              <Text className="font-t3-bold text-lg">{m(step.title)}</Text>
            </View>
            {step.text === undefined ? null : (
              <Text className="text-base text-foreground-muted">{m(step.text)}</Text>
            )}
          </View>
        </ScrollView>
        {props.renderFooter(lost)}
      </Animated.View>
    </View>
  );
  return Platform.OS === "ios" ? (
    <FullWindowOverlay unstable_accessibilityContainerViewIsModal={shown && step.free !== true}>
      {layer}
    </FullWindowOverlay>
  ) : (
    layer
  );
}

/** Takes the touches beside what may be used. */
function Around(props: {
  readonly box: Box;
  readonly window: { readonly width: number; readonly height: number };
}) {
  const { box, window } = props;
  const right = box.x + box.width;
  const bottom = box.y + box.height;
  return (
    <>
      <View className="absolute inset-x-0 top-0" style={{ height: Math.max(0, box.y) }} />
      <View
        className="absolute inset-x-0"
        style={{ top: bottom, height: Math.max(0, window.height - bottom) }}
      />
      <View
        className="absolute left-0"
        style={{ top: box.y, width: Math.max(0, box.x), height: box.height }}
      />
      <View
        className="absolute"
        style={{
          left: right,
          top: box.y,
          width: Math.max(0, window.width - right),
          height: box.height,
        }}
      />
    </>
  );
}

const styles = StyleSheet.create({ hidden: { opacity: 0 } });
