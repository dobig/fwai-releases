// fwai: takes the user through fwai Bot's window on the phone: the conversation, the workbench behind
// its button, and a job. The workbench shows a made-up shop meanwhile, and closes when it is over. What
// really comes up in the window goes first: the tour steps aside until the user goes on with it.
import { useNavigation } from "@react-navigation/native";
import {
  EXAMPLE_JOB,
  hideExampleJobs,
  showExampleJobs,
} from "@t3tools/client-runtime/fwai/bot-jobs/exampleJobs";
import { GUIDE_FIGURE, GUIDE_FIGURE_ICON } from "@t3tools/client-runtime/fwai/guides/fwaiBotShow";
import { FWAI_BOT_TOUR } from "@t3tools/client-runtime/fwai/guides/fwaiBotTourCopy";
import type { FwaiJobId, ScopedThreadRef } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";
import { BackHandler, Keyboard, Platform, useWindowDimensions, View } from "react-native";
import { useReducedMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { IconButton } from "../../components/ui/IconButton";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { useToolbarLayout } from "../../components/ui/useToolbarLayout";
import { useAdaptiveWorkspaceLayout } from "../../features/layout/adaptive-workspace-context";
import { AgentFigureWebView } from "../agentFigure/AgentFigureWebView";
import { AgentGlyph } from "../agentFigure/AgentGlyph";
import { useCloseJobSheets } from "../botJobs/useJobActions";
import { type PhoneRoute, threadOfRoute, useAgentWindowNews } from "./agentWindowHere";
import type { FeatureTourProps } from "./featureGuideContent";
import { TourLayer, type TourStep } from "./TourLayer";
import { sheetToScreen } from "./tourPlace";
import { measureTourSpot, setTourStep, workbenchButtonNow } from "./tourSpots";

const JOB_SHEETS: ReadonlySet<string> = new Set(["BotJobs", "BotJob"]);
const SHEET_RADIUS = Platform.OS === "ios" ? 46 : 28;
/** The sheets keep what they show until they have slid away. */
const SHEETS_GONE_MS = 450;

const isAt = (route: PhoneRoute | undefined, ref: ScopedThreadRef) => {
  const thread = threadOfRoute(route);
  return thread?.threadId === ref.threadId && thread.environmentId === ref.environmentId;
};

export function FwaiBotTour(props: FeatureTourProps & { readonly met: boolean }) {
  const { onGone, onReady, routes, shown } = props;
  const [windowRef] = useState(() => threadOfRoute(routes.at(-1)));
  const { asks, lastSaid } = useAgentWindowNews(windowRef);
  const [at, setAt] = useState(0);
  const [heard, setHeard] = useState(lastSaid);
  const [aside, setAside] = useState(false);
  if (shown && !aside && (asks || lastSaid !== heard)) setAside(true);

  const under = routes.findLast(({ name }) => !JOB_SHEETS.has(name));
  const left =
    windowRef === null ||
    !(aside ? routes.some((route) => isAt(route, windowRef)) : isAt(under, windowRef));
  const gone = useEffectEvent(onGone);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the controller, outside React, that the user went to another page
  useEffect(() => {
    if (left) gone();
  }, [left]);
  if (left) return null;
  if (aside) {
    return isAt(routes.at(-1), windowRef) ? (
      <Aside
        waits={asks}
        onEnd={onGone}
        onContinue={() => {
          setHeard(lastSaid);
          setAside(false);
        }}
      />
    ) : null;
  }
  return (
    <Running
      met={props.met}
      at={at}
      shown={shown}
      windowRef={windowRef}
      routes={routes}
      onStep={setAt}
      onReady={onReady}
      onEnd={onGone}
    />
  );
}

let hiding: ReturnType<typeof setTimeout> | undefined;

function Running(props: {
  readonly met: boolean;
  readonly at: number;
  readonly shown: boolean;
  readonly windowRef: ScopedThreadRef;
  readonly routes: ReadonlyArray<PhoneRoute>;
  readonly onStep: (at: number) => void;
  readonly onReady: () => void;
  readonly onEnd: () => void;
}) {
  const { at, met, onEnd, onReady, onStep, routes, shown, windowRef } = props;
  const gt = useGT();
  const m = useMessages();
  const closeSheets = useCloseJobSheets();
  const steps = useTourSteps(windowRef, met, routes, () => onStep(at + 1));
  const step = steps[at]!;
  const last = at === steps.length - 1;
  const meets = step.id === "meet";

  const begin = useEffectEvent(() => {
    clearTimeout(hiding);
    Keyboard.dismiss();
    showExampleJobs(windowRef, m, Date.now());
  });
  const end = useEffectEvent(() => {
    closeSheets();
    hiding = setTimeout(hideExampleJobs, SHEETS_GONE_MS);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the made-up jobs are in a store outside React, there for the tour and gone when it is over or steps aside
  useEffect(() => {
    if (!shown) return;
    begin();
    return () => end();
  }, [shown]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the workbench, in the navigator's tree, which step it is at
  useEffect(() => {
    if (!shown) return;
    setTourStep(step.id);
    return () => setTourStep(null);
  }, [shown, step.id]);
  const ready = useEffectEvent(onReady);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the controller there is nothing to load; the figure says it itself
  useEffect(() => {
    if (!meets) ready();
  }, [meets]);

  // The last step's sheet can be closed by itself, which is an end like any other.
  const jobShown = routes.some(({ name }) => name === "BotJob");
  const [sawJob, setSawJob] = useState(false);
  if (last && jobShown && !sawJob) setSawJob(true);
  const closed = sawJob && !jobShown;
  const finish = useEffectEvent(onEnd);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the controller, outside React, that the user closed the last sheet
  useEffect(() => {
    if (closed) finish();
  }, [closed]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Android's back button ends the tour instead of leaving the window under it
  useEffect(() => {
    if (!shown) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      finish();
      return true;
    });
    return () => subscription.remove();
  }, [shown]);

  return (
    <TourLayer
      step={step}
      shown={shown}
      onEscape={onEnd}
      {...(meets ? { picture: <Figure onReady={onReady} /> } : {})}
      renderFooter={(lost) => (
        <View className="flex-row flex-wrap items-center gap-1 px-5 pt-3.5 pb-4.5">
          <Text
            accessibilityLabel={gt`Step ${{ step: at + 1 }} of ${{ count: steps.length }}`}
            className="mr-auto text-sm tabular-nums text-foreground-muted"
          >
            {`${at + 1} / ${steps.length}`}
          </Text>
          {last ? null : (
            <Button
              tone="text"
              size="compact"
              label={gt({ context: "feature guide" })`Skip`}
              onPress={onEnd}
            />
          )}
          {step.press !== undefined && !lost ? null : (
            <Button
              tone="primary"
              size="compact"
              label={last ? m(FWAI_BOT_TOUR.start) : gt({ context: "feature guide" })`Next`}
              onPress={() => (last ? onEnd() : onStep(at + 1))}
            />
          )}
        </View>
      )}
    />
  );
}

/** Its steps, each with where on this phone it is. */
function useTourSteps(
  windowRef: ScopedThreadRef,
  met: boolean,
  routes: ReadonlyArray<PhoneRoute>,
  onNext: () => void,
): ReadonlyArray<TourStep> {
  const navigation = useNavigation();
  const window = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const toolbar = useToolbarLayout();
  const { buttonSize } = useAndroidControlSizing();
  const { layout } = useAdaptiveWorkspaceLayout();
  const { environmentId, threadId } = windowRef;
  const bar =
    Platform.OS === "ios"
      ? { middle: insets.top + 22, bottom: insets.top + 54 }
      : {
          // The bar grows for large text, its buttons stay where a bar of this height has them.
          middle: toolbar.paddingTop + Math.min(64, toolbar.height) / 2,
          bottom: toolbar.paddingTop + toolbar.height + toolbar.paddingBottom,
        };
  const inSheet = async (sheet: "workbench" | "details", name: "job" | null = null) => {
    const [whole, part] = await Promise.all([
      measureTourSpot(sheet),
      name === null ? null : measureTourSpot(name),
    ]);
    const box = name === null ? whole : part;
    // Before it slides in, a sheet is as tall as the screen.
    if (whole === null || box === null || whole.height >= window.height) return null;
    if (Platform.OS !== "ios") {
      // Its lower corners are square, so the light's round ones go under the edge of the screen.
      return { spot: name === null ? { ...box, height: box.height + SHEET_RADIUS } : box };
    }
    const ios = { version: Number.parseInt(String(Platform.Version), 10), safeTop: insets.top };
    return { spot: sheetToScreen(box, whole, window, ios) };
  };
  const openWorkbench = () => navigation.navigate("BotJobs", { environmentId, threadId });
  const openJob = () =>
    navigation.navigate("BotJob", { environmentId, jobId: EXAMPLE_JOB as FwaiJobId });
  const isOpen = (sheet: string) => routes.some(({ name }) => name === sheet);
  const bringWorkbench = () => {
    if (!isOpen("BotJobs")) openWorkbench();
  };
  const bringJob = () => {
    if (!isOpen("BotJob")) openJob();
  };
  const { chat, details, job, meet, open, workbench } = FWAI_BOT_TOUR;
  const inWindow: ReadonlyArray<TourStep> = [
    {
      id: "chat",
      ...chat,
      radius: 0,
      look: async () => {
        const composer = await measureTourSpot("composer");
        if (composer === null) return null;
        const pane = { x: composer.x, width: composer.width };
        return {
          spot: { ...pane, y: bar.bottom, height: window.height - bar.bottom },
          floor: composer.y,
        };
      },
    },
    {
      id: "open",
      ...open,
      radius: 24,
      look: async () => {
        const button = workbenchButtonNow();
        // Beside a list the bar is the pane's, whose end is not the screen's.
        if (button === null || layout.usesSplitView) return { spot: null };
        const x =
          window.width -
          insets.right -
          workbenchFromEnd(button.after, window.fontScale, buttonSize);
        return { spot: { x: x - 24, y: bar.middle - 24, width: 48, height: 48 } };
      },
      press: () => {
        openWorkbench();
        onNext();
      },
    },
    {
      id: "workbench",
      ...workbench,
      radius: SHEET_RADIUS,
      look: () => inSheet("workbench"),
      bring: bringWorkbench,
    },
    {
      id: "job",
      title: job.title.phone,
      look: () => inSheet("workbench", "job"),
      press: () => {
        openJob();
        onNext();
      },
      bring: bringWorkbench,
    },
    {
      id: "details",
      ...details,
      radius: SHEET_RADIUS,
      look: () => inSheet("details"),
      free: true,
      bring: bringJob,
    },
  ];
  return met ? inWindow : [{ id: "meet", ...meet }, ...inWindow];
}

/**
 * From the end of the bar to the middle of the button; `after` is how many come behind it. UIKit's
 * buttons grow a little with large text.
 */
const workbenchFromEnd = (after: number, fontScale: number, androidButton: number) =>
  Platform.OS === "ios"
    ? (after === 0 ? 38 : 42 + 60 * after) +
      5 * (after + 1) * Math.max(0, Math.min(1, fontScale - 1))
    : 4 + androidButton * (after + 0.5);

const FIGURE_SCALE = 0.55;
const FIGURE_HEIGHT = 176;
/** A scene that has not come by then is not waited for: the flat icon stands in. */
const SCENE_MS = 4000;
const AWAKE = {
  mood: "awake",
  shrunk: false,
  held: false,
  seated: false,
  lit: false,
  arriving: 0,
} as const;

function Figure({ onReady }: { readonly onReady: () => void }) {
  const reducedMotion = useReducedMotion();
  const [unavailable, setUnavailable] = useState(false);
  const [drawn, setDrawn] = useState(false);
  const still = reducedMotion || unavailable;
  const ready = useEffectEvent(onReady);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- without a scene to wait for the tour can show at once; one that never comes does not hold it
  useEffect(() => {
    if (still || drawn) return ready();
    const timer = setTimeout(() => setUnavailable(true), SCENE_MS);
    return () => clearTimeout(timer);
  }, [drawn, still]);
  return (
    <View
      className="items-center justify-end overflow-hidden bg-primary/12"
      style={{ height: FIGURE_HEIGHT }}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {still ? (
        <View className="flex-1 justify-center">
          <AgentGlyph mood="awake" size={96} />
        </View>
      ) : (
        <View
          pointerEvents="none"
          style={{
            width: GUIDE_FIGURE.width,
            height: GUIDE_FIGURE.height,
            transformOrigin: "bottom",
            transform: [{ scale: FIGURE_SCALE }],
          }}
        >
          <AgentFigureWebView
            state={AWAKE}
            height={GUIDE_FIGURE.height}
            icon={GUIDE_FIGURE_ICON}
            reducedMotion={false}
            startShrink={0}
            onReady={() => setDrawn(true)}
            onShown={() => {}}
            onUnavailable={() => setUnavailable(true)}
          />
        </View>
      )}
    </View>
  );
}

/** The tour waits under the bar for the user to see to what came up. */
function Aside(props: {
  /** A card still waits for the user. */
  readonly waits: boolean;
  readonly onContinue: () => void;
  readonly onEnd: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const toolbar = useToolbarLayout();
  const top =
    Platform.OS === "ios"
      ? insets.top + 60
      : toolbar.paddingTop + toolbar.height + toolbar.paddingBottom + 6;
  return (
    <View pointerEvents="box-none" className="absolute inset-x-0 items-center" style={{ top }}>
      <View
        accessibilityLabel={gt`Tour`}
        className="flex-row items-center gap-1 rounded-full border border-border bg-card p-1.5 shadow-lg"
      >
        <Button
          tone="primary"
          size="compact"
          label={m(FWAI_BOT_TOUR.continue)}
          disabled={props.waits}
          onPress={props.onContinue}
        />
        <IconButton accessibilityLabel={gt`Close`} icon="xmark" onPress={props.onEnd} />
      </View>
    </View>
  );
}
