// fwai: the agent's flat icon with the sign that it has something for the user: a red antenna. As
// one arrives the icon hops twice while rings spread from it, once; in the header nothing moves.
import type { AgentFigureMood } from "@t3tools/client-runtime/fwai/agent-figure";
import {
  AGENT_GLYPH_SIGNAL as SIGNAL,
  AGENT_UNREAD_RED,
} from "@t3tools/client-runtime/fwai/agent-unread-mark";
import { type ReactNode, useEffect } from "react";
import { View } from "react-native";
import Animated, {
  Easing,
  interpolate,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withRepeat,
  withSequence,
  withTiming,
} from "react-native-reanimated";

import { AgentGlyph } from "./AgentGlyph";
import type { AgentUnreadSign } from "./agentUnreadSign";

/** The hop's steps: crouched, at the top, landing, and standing again. */
const HOP = { at: [0, 1, 2, 3, 4], parts: [0.12, 0.38, 0.38, 0.12] };
const HOP_EASING = Easing.bezier(0.3, 0.1, 0.4, 1);

/** A circle around the antenna's end, `radius` in the glyph's units. */
const around = (radius: number, unit: number) => ({
  position: "absolute" as const,
  left: (SIGNAL.x - radius) * unit,
  // The glyph's view box starts two units above its zero.
  top: (SIGNAL.y + 2 - radius) * unit,
  width: radius * 2 * unit,
  height: radius * 2 * unit,
  borderRadius: radius * unit,
});

export function AgentUnreadIcon(props: {
  readonly mood: AgentFigureMood;
  readonly size: number;
  readonly sign: AgentUnreadSign;
  readonly inHeader: boolean;
  readonly reducedMotion: boolean;
}) {
  const { inHeader, mood, sign, size } = props;
  const unit = size / 24;
  const arriving = inHeader || props.reducedMotion ? 0 : sign.arriving;
  const icon = (
    <>
      <AgentGlyph mood={mood} size={size} filled={!inHeader} tone={inHeader ? "icon" : "primary"} />
      {arriving > 0
        ? [0, SIGNAL.ringLagMs].map((lag) => <Ring key={lag} lag={lag} unit={unit} />)
        : null}
      {sign.lit && !inHeader ? (
        <View
          style={[
            around(SIGNAL.halo, unit),
            { backgroundColor: AGENT_UNREAD_RED, opacity: SIGNAL.haloOpacity },
          ]}
        />
      ) : null}
      {sign.lit ? (
        <View style={[around(SIGNAL.dot, unit), { backgroundColor: AGENT_UNREAD_RED }]} />
      ) : null}
    </>
  );
  // A second arrival starts the motion over.
  return arriving > 0 ? (
    <Hop key={arriving} size={size}>
      {icon}
    </Hop>
  ) : (
    <View>{icon}</View>
  );
}

function Hop({ children, size }: { readonly children: ReactNode; readonly size: number }) {
  const step = useSharedValue(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the native animation, which runs outside React
  useEffect(() => {
    const [crouch, rise, fall, stand] = HOP.parts.map((part, index) =>
      withTiming(index + 1, { duration: part * SIGNAL.hopMs, easing: HOP_EASING }),
    ) as [number, number, number, number];
    step.set(withRepeat(withSequence(crouch, rise, fall, stand), SIGNAL.hopTimes));
  }, [step]);
  const style = useAnimatedStyle(() => ({
    transform: [
      { translateY: interpolate(step.get(), HOP.at, [0, 0, -0.22 * size, 0, 0]) },
      { scaleX: interpolate(step.get(), HOP.at, [1, 1.06, 0.97, 1.05, 1]) },
      { scaleY: interpolate(step.get(), HOP.at, [1, 0.92, 1.04, 0.94, 1]) },
    ],
  }));
  return <Animated.View style={[{ transformOrigin: "bottom" }, style]}>{children}</Animated.View>;
}

function Ring({ lag, unit }: { readonly lag: number; readonly unit: number }) {
  const spread = useSharedValue(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the native animation, which runs outside React
  useEffect(() => {
    const grow = withTiming(1, { duration: SIGNAL.ringMs, easing: Easing.out(Easing.quad) });
    spread.set(withDelay(lag, withRepeat(grow, SIGNAL.ringTimes)));
  }, [lag, spread]);
  const style = useAnimatedStyle(() => ({
    opacity: spread.get() === 0 ? 0 : SIGNAL.ringOpacity * (1 - spread.get()),
    transform: [{ scale: interpolate(spread.get(), [0, 1], [SIGNAL.ringFrom, SIGNAL.ringTo]) }],
  }));
  return (
    <Animated.View
      style={[
        around(SIGNAL.ring + SIGNAL.ringWidth / 2, unit),
        { borderWidth: SIGNAL.ringWidth * unit, borderColor: AGENT_UNREAD_RED },
        style,
      ]}
    />
  );
}
