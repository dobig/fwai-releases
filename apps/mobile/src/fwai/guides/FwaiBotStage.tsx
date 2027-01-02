// fwai: the figure in its own guide on the phone: it comes from where it stands on the home page,
// plays each page once and goes back. Drawn over the card, not in it, to cross the page on its way.
import type { AgentFigureState } from "@t3tools/client-runtime/fwai/agent-figure-scene";
import { AGENT_FIGURE_FRAME } from "@t3tools/client-runtime/fwai/agent-figure-glyph";
import { FWAI_BOT_GUIDE_SCENE } from "@t3tools/client-runtime/fwai/guides/fwaiBotGuide";
import {
  createGuideShow,
  GUIDE_EASE,
  GUIDE_FIGURE,
  GUIDE_FIGURE_ICON,
  guideFigureSpot,
  type GuideEase,
  type GuidePoint,
  type GuideShow,
  type GuideSpot,
} from "@t3tools/client-runtime/fwai/guides/fwaiBotShow";
import { type Msg, useMessages } from "gt-react-native";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";
import { View, type ViewStyle } from "react-native";
import Animated, {
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";

import { AppText as Text } from "../../components/ui/AppText";
import { useOpenPersonalAgent } from "../../features/personalAgent/personalAgentActions";
import {
  type AgentFigureHome,
  agentFigureBack,
  readAgentFigureHome,
  setAgentFigureGuided,
} from "../agentFigure/agentFigureGuided";
import { AgentFigureWebView, type AgentFigureWebViewRef } from "../agentFigure/AgentFigureWebView";
import { AgentGlyph } from "../agentFigure/AgentGlyph";
import type { FeatureGuideStageProps } from "./featureGuideContent";

const ARRIVE_MS = 850;
const RETURN_MS = 800;
const FADE_MS = 220;
/** A scene that has not come by then is not waited for: the flat icon stands in. */
const SCENE_MS = 4000;
const BACK_MS = 2500;

const AWAKE: AgentFigureState = {
  mood: "awake",
  shrunk: false,
  held: false,
  seated: false,
  lit: false,
  arriving: 0,
};
const EASE = {
  arrive: Easing.bezier(...GUIDE_EASE.arrive),
  carry: Easing.bezier(...GUIDE_EASE.carry),
} satisfies Record<GuideEase, unknown>;

/** The canvas laid over the home page's figure, or over its icon. */
function spotOver(home: AgentFigureHome, flat: boolean): GuideSpot {
  const scale = flat ? home.icon.size / GUIDE_FIGURE.icon : home.height / GUIDE_FIGURE.height;
  const x = home.x - (GUIDE_FIGURE.width * scale) / 2;
  return flat
    ? {
        scale,
        x,
        y:
          home.bottom -
          home.icon.centerFromBottom -
          (GUIDE_FIGURE.height - GUIDE_FIGURE.icon / 2) * scale,
      }
    : { scale, x, y: home.bottom - home.height };
}

type Part = "ask" | "reply" | "menu" | "pointer";

export function FwaiBotStage(
  props: FeatureGuideStageProps & {
    /** What is said beside the figure on the first page. */
    readonly scene?: { readonly ask: string | Msg; readonly reply: string | Msg };
  },
) {
  const { onGone, onReady, page, phase, stage, started } = props;
  const m = useMessages();
  const said = props.scene ?? FWAI_BOT_GUIDE_SCENE;
  const reducedMotion = useReducedMotion();
  const [unavailable, setUnavailable] = useState(false);
  /** Less motion wanted, or no scene: the flat icon, and each page as it ends. */
  const still = reducedMotion || unavailable;
  const [startShrink] = useState<0 | 1>(() => (readAgentFigureHome()?.flat === true ? 1 : 0));
  const scene = useRef<AgentFigureWebViewRef>(null);
  const show = useRef<GuideShow | null>(null);
  const [on, setOn] = useState<Readonly<Record<Part, boolean>>>({
    ask: false,
    reply: false,
    menu: false,
    pointer: false,
  });
  const [hot, setHot] = useState<number | null>(null);
  const [pressing, setPressing] = useState<"tap" | "menu" | null>(null);
  const menu = useRef<GuidePoint>({ x: 0, y: 0 });
  const entries = useRef<Array<GuidePoint>>([]);

  const x = useSharedValue(0);
  const y = useSharedValue(0);
  const scale = useSharedValue(1);
  const shown = useSharedValue(0);
  const flat = useSharedValue(startShrink);
  const floorX = useSharedValue(0);
  const pointerX = useSharedValue(0);
  const pointerY = useSharedValue(0);

  const ready = useEffectEvent(onReady);
  const gone = useEffectEvent(onGone);
  // The card is laid out first: the figure needs its place to travel to.
  const laidOut = stage !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- without a scene to wait for the guide can show at once; a scene that never comes does not hold it
  useEffect(() => {
    if (!laidOut || phase !== "preparing") return;
    if (still) return ready();
    const timer = setTimeout(() => setUnavailable(true), SCENE_MS);
    return () => clearTimeout(timer);
  }, [laidOut, phase, still]);
  const [drawn, setDrawn] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the scene in the WebView has drawn and the card is laid out: the guide can show
  useEffect(() => {
    if (drawn && laidOut && phase === "preparing") ready();
  }, [drawn, laidOut, phase]);

  const place = (to: GuideSpot, ms: number, ease: GuideEase) => {
    const timing = { duration: ms, easing: EASE[ease] };
    x.set(ms === 0 ? to.x : withTiming(to.x, timing));
    y.set(ms === 0 ? to.y : withTiming(to.y, timing));
    scale.set(ms === 0 ? to.scale : withTiming(to.scale, timing));
  };
  const box = useRef(stage);
  const within = (to: GuideSpot): GuideSpot => ({
    ...to,
    x: to.x + (box.current?.x ?? 0),
    y: to.y + (box.current?.y ?? 0),
  });
  const begin = useEffectEvent((isStill: boolean) => {
    const size = () => ({
      width: box.current?.width ?? 0,
      height: box.current?.height ?? 0,
    });
    const playing = createGuideShow({
      end: "phone",
      still: isStill,
      stage: size,
      parts: {
        figure: () => scene.current,
        moveFigure: (to, ms, ease) => place(within(to), ms, ease),
        moveFloor: (to) => floorX.set(withTiming(to, { duration: isStill ? 0 : 500 })),
        show: (part, next) => setOn((was) => (was[part] === next ? was : { ...was, [part]: next })),
        highlight: setHot,
        entryAt: (entry) => ({
          x: menu.current.x + 58,
          y: menu.current.y + (entries.current[entry]?.y ?? 0),
        }),
        movePointer: (to, ms) => {
          const timing = { duration: ms, easing: EASE.carry };
          pointerX.set(ms === 0 ? to.x : withTiming(to.x, timing));
          pointerY.set(ms === 0 ? to.y : withTiming(to.y, timing));
        },
        press: setPressing,
      },
    });
    show.current = playing;
    const home = isStill ? null : readAgentFigureHome();
    setAgentFigureGuided("away");
    if (home === null) {
      place(within(guideFigureSpot(size(), 0)), 0, "arrive");
      shown.set(withTiming(1, { duration: isStill ? 0 : FADE_MS }));
    } else {
      place(spotOver(home, startShrink === 1), 0, "arrive");
      shown.set(1);
    }
    playing.page(page, home === null ? 0 : ARRIVE_MS);
    return playing.stop;
  });
  const open = phase === "open" && laidOut;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- plays the show on the laid-out card, outside React
  useEffect(() => {
    if (open) return begin(still);
  }, [open, still]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the home page's figure comes back once this one is gone
  useEffect(() => () => setAgentFigureGuided(null), []);

  const turned = useRef(page);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a rotation or longer words move the card, and the figure with it; a new page plays from its start
  useEffect(() => {
    const previous = box.current;
    box.current = stage;
    if (turned.current !== page) {
      turned.current = page;
      show.current?.page(page);
    } else if (
      previous !== null &&
      stage !== null &&
      (previous.width !== stage.width || previous.height !== stage.height)
    ) {
      show.current?.settle();
    } else if (previous !== null && stage !== null && previous.y !== stage.y) {
      y.set(withTiming(y.get() + stage.y - previous.y, { duration: 150 }));
    }
  }, [page, stage, y]);

  const openAgent = useOpenPersonalAgent();
  const leave = useEffectEvent((): Promise<unknown> => {
    if (started) openAgent();
    const home = started || still ? null : readAgentFigureHome();
    if (home === null) {
      show.current?.stop();
      shown.set(withTiming(0, { duration: FADE_MS }));
      return new Promise((resolve) => setTimeout(resolve, FADE_MS));
    }
    const back = agentFigureBack();
    setAgentFigureGuided("returning");
    const to = spotOver(home, home.staysFlat);
    const origin = within({ x: 0, y: 0, scale: 1 });
    show.current?.leave(
      { ...to, x: to.x - origin.x, y: to.y - origin.y },
      { shrunk: home.staysFlat, seated: home.seated },
      RETURN_MS,
    );
    return Promise.all([
      new Promise((resolve) => setTimeout(resolve, RETURN_MS + 50)),
      Promise.race([back, new Promise((resolve) => setTimeout(resolve, BACK_MS))]),
    ]);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- plays the way out, then tells the guide it is over
  useEffect(() => {
    if (phase !== "leaving") return;
    let here = true;
    void leave().then(() => {
      if (here) gone();
    });
    return () => void (here = false);
  }, [phase]);

  const bodyStyle = useAnimatedStyle(() => ({
    opacity: shown.get(),
    transform: [{ translateX: x.get() }, { translateY: y.get() }, { scale: scale.get() }],
  }));
  const iconStyle = useAnimatedStyle(() => ({ opacity: flat.get() }));
  const floorStyle = useAnimatedStyle(() => ({
    opacity: shown.get(),
    transform: [{ translateX: floorX.get() }],
  }));
  const pointerStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: pointerX.get() }, { translateY: pointerY.get() }],
  }));
  if (stage === null) return null;
  const playing = phase === "open";
  return (
    <View
      className="absolute inset-0"
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <View
        className="absolute"
        style={{ left: stage.x, top: stage.y, width: stage.width, height: stage.height }}
      >
        {playing ? (
          <Animated.View
            className="absolute bottom-3 rounded-full bg-primary/15"
            style={[{ left: stage.width / 2 - 70, width: 140, height: 26 }, floorStyle]}
          />
        ) : null}
        {still ? (
          <Animated.View className="absolute inset-x-0 bottom-7 items-center" style={floorStyle}>
            <AgentGlyph mood="awake" size={112} filled tone="primary" />
          </Animated.View>
        ) : null}
      </View>
      {still ? null : (
        <Animated.View
          style={[
            {
              position: "absolute",
              left: 0,
              top: 0,
              width: GUIDE_FIGURE.width,
              height: GUIDE_FIGURE.height,
              transformOrigin: "top left",
            },
            bodyStyle,
          ]}
        >
          <View
            className="absolute inset-x-0 bottom-0"
            style={{ height: GUIDE_FIGURE.height * (1 + AGENT_FIGURE_FRAME.headroom) }}
          >
            <AgentFigureWebView
              ref={scene}
              state={
                startShrink === 1 && phase === "preparing" ? { ...AWAKE, shrunk: true } : AWAKE
              }
              height={GUIDE_FIGURE.height}
              icon={GUIDE_FIGURE_ICON}
              reducedMotion={false}
              startShrink={startShrink}
              directed
              onReady={() => setDrawn(true)}
              onShown={(is) => flat.set(withTiming(is === "whole" ? 0 : 1, { duration: 160 }))}
              onUnavailable={() => setUnavailable(true)}
            />
          </View>
          <Animated.View
            className="absolute bottom-0"
            style={[{ left: (GUIDE_FIGURE.width - GUIDE_FIGURE.icon) / 2 }, iconStyle]}
          >
            <AgentGlyph mood="awake" size={GUIDE_FIGURE.icon} filled tone="primary" />
          </Animated.View>
        </Animated.View>
      )}
      <View
        className="absolute"
        style={{ left: stage.x, top: stage.y, width: stage.width, height: stage.height }}
      >
        <Fading on={playing && on.ask} style={{ right: 12, top: 14, maxWidth: 150 }}>
          <View className="rounded-2xl rounded-br-md bg-primary px-3 py-2">
            <Text maxFontSizeMultiplier={1.2} className="text-xs text-primary-foreground">
              {m(said.ask)}
            </Text>
          </View>
        </Fading>
        <Fading on={playing && on.reply} style={{ left: 12, top: 62, maxWidth: 96 }}>
          <View className="rounded-2xl rounded-br-md bg-screen px-3 py-2">
            <Text maxFontSizeMultiplier={1.2} className="text-xs">
              {m(said.reply)}
            </Text>
          </View>
        </Fading>
        <Fading
          on={playing && on.menu}
          style={{ right: 8, bottom: 72, minWidth: 122, maxWidth: 140 }}
          onPlace={(at) => (menu.current = at)}
        >
          <View className="rounded-xl border border-border bg-screen p-1">
            {FWAI_BOT_GUIDE_SCENE.menu.map((entry, index) => (
              <View
                key={m(entry)}
                className={hot === index ? "rounded-lg bg-primary px-2.5 py-1.5" : "px-2.5 py-1.5"}
                onLayout={({ nativeEvent: { layout } }) => {
                  entries.current[index] = { x: layout.x, y: layout.y + layout.height / 2 };
                }}
              >
                <Text
                  maxFontSizeMultiplier={1.2}
                  className={hot === index ? "text-xs text-primary-foreground" : "text-xs"}
                >
                  {m(entry)}
                </Text>
              </View>
            ))}
          </View>
        </Fading>
        {/* A finger: its ring grows while it is held down. */}
        <Animated.View className="absolute top-0 left-0" style={pointerStyle}>
          <Fading on={playing && on.pointer} style={{ left: -24, top: -24 }}>
            <View className="size-12 items-center justify-center">
              <Ring press={pressing} />
              <View className="size-7.5 rounded-full border-2 border-white bg-neutral-500/50" />
            </View>
          </Fading>
        </Animated.View>
      </View>
    </View>
  );
}

function Fading(props: {
  readonly on: boolean;
  readonly style: ViewStyle;
  readonly onPlace?: (at: GuidePoint) => void;
  readonly children: ReactNode;
}) {
  const { on, onPlace } = props;
  const reducedMotion = useReducedMotion();
  const shown = useSharedValue(on ? 1 : 0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fades on the UI thread
  useEffect(() => {
    shown.set(withTiming(on ? 1 : 0, { duration: reducedMotion ? 0 : 250 }));
  }, [on, reducedMotion, shown]);
  const style = useAnimatedStyle(() => ({
    opacity: shown.get(),
    transform: [{ scale: 0.92 + 0.08 * shown.get() }],
  }));
  return (
    <Animated.View
      style={[{ position: "absolute" }, props.style, style]}
      onLayout={({ nativeEvent: { layout } }) => onPlace?.({ x: layout.x, y: layout.y })}
    >
      {props.children}
    </Animated.View>
  );
}

function Ring({ press }: { readonly press: "tap" | "menu" | null }) {
  const grown = useSharedValue(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- grows on the UI thread for as long as the finger is held
  useEffect(() => {
    grown.set(press === null ? 0 : withTiming(1, { duration: press === "menu" ? 700 : 180 }));
  }, [grown, press]);
  const style = useAnimatedStyle(() => ({
    opacity: grown.get() === 0 ? 0 : 1,
    transform: [{ scale: 0.4 + 0.6 * grown.get() }],
  }));
  return (
    <Animated.View
      className="absolute inset-0 rounded-full border-2 border-primary"
      style={style}
    />
  );
}
