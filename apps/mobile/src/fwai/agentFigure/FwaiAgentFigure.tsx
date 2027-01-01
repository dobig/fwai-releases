// fwai: the personal agent as a figure over the phone's home page, and nowhere else: a chat needs the
// whole screen. It sits on the new-chat button until it is dragged away; pressing it opens the
// agent's conversation, holding it opens its menu. It is gone while the agent is off.
import { useAtomValue } from "@effect/atom-react";
import { AGENT_FIGURE_REST_MS, agentFigureMood } from "@t3tools/client-runtime/fwai/agent-figure";
import {
  AGENT_FIGURE_FRAME,
  AGENT_GLYPH_BOTTOM,
} from "@t3tools/client-runtime/fwai/agent-figure-glyph";
import { AGENT_FIGURE_MENU } from "@t3tools/client-runtime/fwai/guides/fwaiBotGuide";
import { useNavigation } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";
import { Platform, Pressable, useWindowDimensions, View } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, {
  runOnJS,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { useSoftKeyboardShowing } from "../../features/keyboard/useSoftKeyboardShowing";
import {
  useOpenPersonalAgent,
  usePersonalAgentToggle,
} from "../../features/personalAgent/personalAgentActions";
import { openSettings } from "../../features/settings/settings-navigation";
import { useAppActive } from "../../lib/appState";
import { agentWorkingAtom, personalAgent } from "../../state/personalAgent";
import { useAtomCommand } from "../../state/use-atom-command";
import type { PhoneRoute } from "../guides/agentWindowHere";
import { FeatureGuideHost } from "../guides/FeatureGuideHost";
import { useTourStep } from "../guides/tourSpots";
import { agentFigureIsBack, noteAgentFigureHome, useAgentFigureGuided } from "./agentFigureGuided";
import { useAgentFigurePreferences } from "./agentFigurePreferences";
import { useAgentFigureNotice, useAgentFigureSeat } from "./AgentFigureSeat";
import { AgentFigureWebView, type AgentFigureWebViewRef } from "./AgentFigureWebView";
import { AgentUnreadIcon } from "./AgentUnreadIcon";
import {
  useAgentArrivalsSeen,
  useAgentFigureName,
  useAgentUnreadSign,
  useFollowAgentUnread,
} from "./agentUnreadSign";
import { agentFigureHeaderSpot } from "./agentFigureHeaderSpot";

const HEIGHT = 94;
const WIDTH = HEIGHT * AGENT_FIGURE_FRAME.aspect;
const ICON_SIZE = 38;
/** The canvas below the hips: legs, which hang over the button it sits on. */
const BELOW_HIPS = HEIGHT * (1 - AGENT_FIGURE_FRAME.hip);
/** The icon floats this far above the button instead of touching it. */
const ICON_GAP = 8;
const ICON_BOTTOM = BELOW_HIPS + ICON_GAP - (1 - AGENT_GLYPH_BOTTOM) * ICON_SIZE;
const ICON = { size: ICON_SIZE * 0.83, centerFromBottom: ICON_BOTTOM + ICON_SIZE * 0.41 } as const;
const HEADER_ICON_SCALE = 24 / ICON_SIZE;
const SEAT_REACH = { x: 70, y: 64 };
const EDGE = 4;
const WITHOUT_SEAT = 96;

/** The app's pages with the figure over them. */
export function FwaiAgentFigureLayer(props: {
  /** The pages that are open, the one on screen last. */
  readonly routes: ReadonlyArray<PhoneRoute>;
  readonly children: ReactNode;
}) {
  const step = useTourStep();
  // The tour's last step is about what is under it.
  const guided = useAgentFigureGuided() !== null || (step !== null && step !== "details");
  const pages = (
    <>
      {Platform.OS === "android" ? (
        // iOS keeps a screen reader in the guide by itself. Without `collapsable`, a guide that ends as a
        // sheet opens takes this view out from around the pages, and the sheet lands under the others.
        <View
          collapsable={false}
          className="flex-1"
          importantForAccessibility={guided ? "no-hide-descendants" : "auto"}
        >
          {props.children}
        </View>
      ) : (
        props.children
      )}
      <HomeFigure routeName={props.routes.at(-1)?.name} />
      <FeatureGuideHost routes={props.routes} />
    </>
  );
  // On Android the native view around the pages lays its children out in a row by itself, whatever
  // their style says: a second child lands a screen's width to the right.
  return Platform.OS === "android" ? (
    <View collapsable={false} className="flex-1">
      {pages}
    </View>
  ) : (
    pages
  );
}

function HomeFigure({ routeName }: { readonly routeName: string | undefined }) {
  const { agent } = useAtomValue(personalAgent.stateValueAtom);
  const { loaded } = useAgentFigurePreferences();
  const typing = useSoftKeyboardShowing();
  const active = useAppActive();
  useFollowAgentUnread();
  const refresh = useAtomCommand(personalAgent.refreshOnForeground, { reportFailure: false });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the relay's agent inbox when the app comes forward (the message channel reads it on that wake itself); the push channel keeps it current
  useEffect(() => {
    if (active) void refresh();
  }, [active, refresh]);
  const guided = useAgentFigureGuided();
  useAgentArrivalsSeen(guided !== null);
  if (agent === null || !loaded || typing || routeName !== "Home" || guided === "away") return null;
  return <Figure returning={guided === "returning"} />;
}

/** `returning`: its guide is bringing it back here, so it is drawn but not to be seen yet. */
function Figure({ returning }: { readonly returning: boolean }) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const openAgent = useOpenPersonalAgent();
  const toggle = usePersonalAgentToggle();
  const { change, mode, place, spot } = useAgentFigurePreferences();
  const working = useAtomValue(agentWorkingAtom);
  const seatPlace = useAgentFigureSeat();
  const notice = useAgentFigureNotice();
  const window = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const reducedMotion = useReducedMotion();

  // It rests when nothing has touched it since; a touch, new work or an arrival counts one up.
  const [touches, setTouches] = useState(0);
  const [restedAfter, setRestedAfter] = useState(-1);
  const [held, setHeld] = useState(false);
  const [startShrink] = useState<0 | 1>(returning && mode === "live" && place !== "bar" ? 0 : 1);
  const [flat, setFlat] = useState(startShrink === 1);
  const [unavailable, setUnavailable] = useState(false);
  const scene = useRef<AgentFigureWebViewRef>(null);
  const rested = restedAfter === touches;
  const touch = () => setTouches((count) => count + 1);
  const sign = useAgentUnreadSign(touch);
  const name = useAgentFigureName();
  if (working && rested) touch();
  const busy = working || held;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer: it falls asleep after three minutes with nothing going on
  useEffect(() => {
    if (busy) return;
    const timer = setTimeout(() => setRestedAfter(touches), AGENT_FIGURE_REST_MS);
    return () => clearTimeout(timer);
  }, [busy, touches]);

  const inHeader = place === "bar";
  const seat = !inHeader && notice === 0 && spot === null ? seatPlace : null;
  const mood = agentFigureMood({ working, rested });
  const shrunk = mode === "static" || rested || inHeader;
  const live = !unavailable && (!shrunk || !flat);
  const drawnFlat = shrunk || unavailable;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- as its icon it has no scene to wait for, so its guide may hand over at once
  useEffect(() => {
    if (returning && drawnFlat) agentFigureIsBack();
  }, [drawnFlat, returning]);

  // A notice above the bar has buttons of its own at its end: the figure stands on it meanwhile.
  const lowest =
    notice > 0 && seatPlace !== null ? seatPlace.floor - notice : window.height - insets.bottom;
  const highest = insets.top + HEIGHT;
  const target = (() => {
    if (inHeader) {
      const header = agentFigureHeaderSpot(window.width, insets.top);
      return { x: header.x, bottom: header.y + ICON.centerFromBottom };
    }
    if (seat !== null) return { x: seat.centerX, bottom: seat.top + BELOW_HIPS };
    const right = spot === null || spot.x >= 0.5;
    return {
      x: right ? window.width - WIDTH / 2 - EDGE : WIDTH / 2 + EDGE,
      bottom:
        spot === null
          ? notice > 0
            ? lowest
            : lowest - WITHOUT_SEAT
          : Math.max(highest, Math.min(lowest, spot.y * window.height)),
    };
  })();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- its guide, outside this tree, starts from here and comes back here
  useEffect(() =>
    noteAgentFigureHome({
      x: target.x,
      bottom: target.bottom,
      height: HEIGHT,
      icon: {
        size: ICON_SIZE * (inHeader ? HEADER_ICON_SCALE : 1),
        centerFromBottom: ICON_BOTTOM + ICON_SIZE / 2,
      },
      flat,
      staysFlat: mode === "static" || inHeader,
      seated: seat !== null,
    }),
  );
  const x = useSharedValue(target.x);
  const bottom = useSharedValue(target.bottom);
  const startX = useSharedValue(0);
  const startBottom = useSharedValue(0);
  const lastX = useSharedValue(0);
  const iconShown = useSharedValue<number>(startShrink);
  const iconScale = useSharedValue(inHeader ? HEADER_ICON_SCALE : 1);
  const travel = useEffectEvent((toX: number, toBottom: number) => {
    const timing = { duration: reducedMotion ? 0 : 320 };
    x.set(withTiming(toX, timing));
    bottom.set(withTiming(toBottom, timing));
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves the figure to its place; a drag moves it without a render
  useEffect(() => {
    if (!held) travel(target.x, target.bottom);
  }, [held, target.x, target.bottom]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- grows or shrinks the icon as it moves between the header and the screen
  useEffect(() => {
    iconScale.set(
      withTiming(inHeader ? HEADER_ICON_SCALE : 1, { duration: reducedMotion ? 0 : 320 }),
    );
  }, [iconScale, inHeader, reducedMotion]);

  const onShown = (shown: "whole" | "fading" | "flat") => {
    iconShown.set(withTiming(shown === "whole" ? 0 : 1, { duration: reducedMotion ? 0 : 160 }));
    setFlat(shown === "flat");
  };
  const onUnavailable = () => {
    setUnavailable(true);
    setFlat(true);
    iconShown.set(1);
  };
  const lift = () => {
    setHeld(true);
    touch();
  };
  const swing = (pixels: number) => scene.current?.swing(pixels);
  /** Near the button it sits down again; anywhere else it goes to the nearer side, off the text. */
  const drop = (atX: number, atBottom: number) => {
    setHeld(false);
    touch();
    const near =
      seatPlace !== null &&
      Math.abs(atX - seatPlace.centerX) < SEAT_REACH.x &&
      Math.abs(atBottom - BELOW_HIPS - seatPlace.top) < SEAT_REACH.y;
    change({
      spot: near ? null : { x: atX < window.width / 2 ? 0 : 1, y: atBottom / window.height },
    });
  };
  const pan = usePanGesture({
    enabled: !inHeader,
    minDistance: 8,
    onActivate: () => {
      "worklet";
      startX.set(x.get());
      startBottom.set(bottom.get());
      lastX.set(0);
      runOnJS(lift)();
    },
    onUpdate: (event) => {
      "worklet";
      const toX = startX.get() + event.translationX;
      const toBottom = startBottom.get() + event.translationY;
      x.set(Math.max(WIDTH / 2, Math.min(window.width - WIDTH / 2, toX)));
      bottom.set(Math.max(highest, Math.min(lowest, toBottom)));
      if (Math.abs(event.translationX - lastX.get()) > 6) {
        runOnJS(swing)(event.translationX - lastX.get());
        lastX.set(event.translationX);
      }
    },
    onDeactivate: () => {
      "worklet";
      runOnJS(drop)(x.get(), bottom.get());
    },
  });

  const boxStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: x.get() - WIDTH / 2 }, { translateY: bottom.get() - HEIGHT }],
  }));
  const iconStyle = useAnimatedStyle(() => ({
    opacity: iconShown.get(),
    transform: [{ scale: iconScale.get() }],
  }));

  const act = (action: string) => {
    if (action === "static" || action === "live") {
      touch();
      change({ mode: action });
    } else if (action === "hide") change({ place: "bar" });
    else if (action === "show") change({ place: "float" });
    else if (action === "settings") openSettings(navigation, "SettingsAgent");
    else if (action === "off") {
      Dialog.confirm({
        title: gt`Turn off fwai Bot?`,
        message: gt`It stops answering colleagues.`,
        confirmText: gt`Turn off`,
        destructive: true,
        onConfirm: () => void toggle.set(false),
      });
    }
  };
  // The legs hang over the new-chat button: that part stays the button's.
  const touchArea = flat
    ? { left: (WIDTH - 48) / 2, bottom: ICON_BOTTOM - 2, width: 48, height: 48 }
    : {
        left: (WIDTH - 64) / 2,
        bottom: seat === null ? 0 : BELOW_HIPS,
        width: 64,
        height: HEIGHT - (seat === null ? 0 : BELOW_HIPS),
      };
  return (
    <Animated.View
      pointerEvents="box-none"
      style={[
        { position: "absolute", left: 0, top: 0, width: WIDTH, height: HEIGHT },
        boxStyle,
        returning && { opacity: 0 },
      ]}
    >
      {live ? (
        <View
          pointerEvents="none"
          className="absolute inset-x-0 bottom-0"
          style={{ height: HEIGHT * (1 + AGENT_FIGURE_FRAME.headroom) }}
        >
          <AgentFigureWebView
            ref={scene}
            state={{ mood, shrunk, held, seated: seat !== null, ...sign }}
            height={HEIGHT}
            icon={ICON}
            reducedMotion={reducedMotion}
            startShrink={startShrink}
            onReady={agentFigureIsBack}
            onShown={onShown}
            onUnavailable={onUnavailable}
          />
        </View>
      ) : null}
      <Animated.View
        pointerEvents="none"
        style={[
          { position: "absolute", left: (WIDTH - ICON_SIZE) / 2, bottom: ICON_BOTTOM },
          iconStyle,
        ]}
      >
        <AgentUnreadIcon
          mood={mood}
          size={ICON_SIZE}
          sign={sign}
          inHeader={inHeader}
          reducedMotion={reducedMotion}
        />
      </Animated.View>
      <GestureDetector gesture={pan}>
        <View style={[{ position: "absolute" }, touchArea]}>
          <Menu
            shouldOpenOnLongPress
            style={{ flex: 1 }}
            actions={[
              ...(inHeader
                ? [{ id: "show", title: gt`Show on screen` }]
                : [
                    mode === "live"
                      ? { id: "static", title: m(AGENT_FIGURE_MENU.still) }
                      : { id: "live", title: m(AGENT_FIGURE_MENU.animated) },
                    { id: "hide", title: m(AGENT_FIGURE_MENU.shrink) },
                  ]),
              { id: "settings", title: m(AGENT_FIGURE_MENU.settings) },
              { id: "off", title: m(AGENT_FIGURE_MENU.off), attributes: { destructive: true } },
            ]}
            onPressAction={({ nativeEvent }) => act(nativeEvent.event)}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={name}
              accessibilityHint={inHeader ? gt`Shows it on screen` : gt`Opens its conversation`}
              style={{ flex: 1 }}
              onPress={() => {
                touch();
                if (inHeader) change({ place: "float" });
                else openAgent();
              }}
            />
          </Menu>
        </View>
      </GestureDetector>
    </Animated.View>
  );
}
