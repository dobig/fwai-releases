// fwai: takes the user through fwai Bot's window. The workbench shows a made-up shop meanwhile, and
// everything is put back as it was. What really comes up in the window goes first: the tour steps
// aside until the user goes on with it.
import { useAtomValue } from "@effect/atom-react";
import type { AgentFigure } from "@t3tools/client-runtime/fwai/agent-figure-scene";
import {
  hideExampleJobs,
  showExampleJobs,
} from "@t3tools/client-runtime/fwai/bot-jobs/exampleJobs";
import { GUIDE_FIGURE, GUIDE_FIGURE_ICON } from "@t3tools/client-runtime/fwai/guides/fwaiBotShow";
import { FWAI_BOT_TOUR } from "@t3tools/client-runtime/fwai/guides/fwaiBotTourCopy";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { XIcon } from "lucide-react";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "../../components/ui/button";
import { requestWorkspaceContentFocus } from "../../lib/workspaceFocus";
import { rightPanelHostRef, useRightPanelStore } from "../../rightPanelStore";
import { AgentFigureCanvas } from "../agentFigure/AgentFigureCanvas";
import { setAgentFigureGuided } from "../agentFigure/agentFigureGuided";
import { prefersReducedMotion } from "../agentFigure/agentFigurePlace";
import { AgentGlyph } from "../agentFigure/AgentGlyph";
import { botJobs } from "../botJobs/botJobsState";
import { useBotJobsView, useJobsPanel } from "../botJobs/botJobsView";
import { useAgentWindowHere, useAgentWindowNews } from "./agentWindowHere";
import type { FeatureTourProps } from "./featureGuideContent";
import { TourLayer } from "./TourLayer";
import { tourSteps } from "./tourSteps";
import "./fwaiBotTour.css";

export function FwaiBotTour(props: FeatureTourProps & { readonly met: boolean }) {
  const { onGone, shown } = props;
  const here = useAgentWindowHere();
  const [windowRef] = useState(here);
  const gone = useEffectEvent(onGone);
  const left = windowRef === null || here?.threadId !== windowRef.threadId;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the controller, outside React, that the user went to another page
  useEffect(() => {
    if (left) gone();
  }, [left]);
  if (left || windowRef === null) return null;
  return <TourOfWindow {...props} shown={shown} windowRef={windowRef} />;
}

function TourOfWindow({
  met,
  onGone,
  onReady,
  shown,
  windowRef,
}: FeatureTourProps & { readonly met: boolean; readonly windowRef: ScopedThreadRef }) {
  const steps = tourSteps(met);
  const [at, setAt] = useState(0);
  const { asks, lastSaid } = useAgentWindowNews(windowRef);
  const [heard, setHeard] = useState(lastSaid);
  const [aside, setAside] = useState(false);
  if (shown && !aside && (asks || lastSaid !== heard)) setAside(true);
  // The list stays read while the made-up one stands in for it.
  useAtomValue(botJobs.listAtom(windowRef.environmentId));
  const end = () => {
    onGone();
    requestWorkspaceContentFocus(document);
  };
  if (aside) {
    return (
      <Aside
        waits={asks}
        onEnd={end}
        onContinue={() => {
          setHeard(lastSaid);
          setAside(false);
        }}
      />
    );
  }
  return (
    <Running
      steps={steps}
      at={at}
      shown={shown}
      windowRef={windowRef}
      onStep={setAt}
      onReady={onReady}
      onEnd={end}
    />
  );
}

/** The workbench as the tour needs it, and back as it was. */
function setTheStage(windowRef: ScopedThreadRef, m: ReturnType<typeof useMessages>): () => void {
  const key = scopedThreadKey(windowRef);
  const hostKey = scopedThreadKey(rightPanelHostRef(windowRef));
  const panels = useRightPanelStore.getState();
  const panel = panels.byThreadKey[hostKey];
  const card = panels.threadPanelVisibilityByThreadKey[key];
  const view = useBotJobsView.getState();
  showExampleJobs(windowRef, m, Date.now());
  useBotJobsView.setState({ open: null, filter: null, stop: null });
  panels.setMaximized(rightPanelHostRef(windowRef), false);
  panels.close(windowRef);
  return () => {
    const back = <Value,>(all: Record<string, Value>, one: string, value: Value | undefined) => {
      const { [one]: _, ...others } = all;
      return value === undefined ? others : { ...others, [one]: value };
    };
    useBotJobsView.setState({ ...view, open: null });
    useRightPanelStore.setState((state) => ({
      byThreadKey: back(state.byThreadKey, hostKey, panel),
      threadPanelVisibilityByThreadKey: back(state.threadPanelVisibilityByThreadKey, key, card),
    }));
    hideExampleJobs();
  };
}

function Running(props: {
  readonly steps: ReturnType<typeof tourSteps>;
  readonly at: number;
  readonly shown: boolean;
  readonly windowRef: ScopedThreadRef;
  readonly onStep: (at: number) => void;
  readonly onReady: () => void;
  readonly onEnd: () => void;
}) {
  const { at, onEnd, onReady, onStep, shown, steps, windowRef } = props;
  const gt = useGT();
  const m = useMessages();
  const step = steps[at]!;
  const count = steps.length;
  const last = at === count - 1;
  const stage = useEffectEvent(() => setTheStage(windowRef, m));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sets the panels' stores, outside React, for the tour and back when it is over or steps aside
  useLayoutEffect(() => (shown ? stage() : undefined), [shown]);
  const ready = useEffectEvent(onReady);
  const meets = step.id === "meet";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the controller there is nothing to load; the figure says it itself
  useEffect(() => {
    if (!meets) ready();
  }, [meets]);

  // The user pressed it: on to what it opened.
  const allShown = useJobsPanel(windowRef, "today").open;
  const jobShown = useBotJobsView(({ open }) => open !== null);
  const next = useEffectEvent(() => onStep(at + 1));
  const pressed = (step.id === "all" && allShown) || (step.id === "job" && jobShown);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the press is the app's own, on its own button; the tour hears of it from the panel's store
  useEffect(() => {
    if (shown && pressed) next();
  }, [shown, pressed]);

  return (
    <TourLayer
      step={step}
      shown={shown}
      onBring={() => step.bring?.(windowRef)}
      onEscape={onEnd}
      {...(meets ? { picture: <Figure onReady={onReady} /> } : {})}
      footer={
        <div className="mt-3 flex items-center gap-1.5">
          <span className="me-auto text-xs text-muted-foreground tabular-nums">
            <span className="sr-only">{gt`Step ${{ step: at + 1 }} of ${{ count }}`}</span>
            <span aria-hidden>
              {at + 1} / {count}
            </span>
          </span>
          {last ? null : (
            <Button size="sm" variant="ghost" onClick={onEnd}>
              {gt({ context: "feature guide" })`Skip`}
            </Button>
          )}
          {step.press !== undefined ? null : (
            <Button size="sm" data-tour-next="" onClick={() => (last ? onEnd() : onStep(at + 1))}>
              {last ? m(FWAI_BOT_TOUR.start) : gt({ context: "feature guide" })`Next`}
            </Button>
          )}
        </div>
      }
    />
  );
}

const FIGURE_SCALE = 0.55;
const NO_SIGN = { lit: false, arriving: 0 } as const;

function Figure({ onReady }: { readonly onReady: () => void }) {
  const [still, setStill] = useState(prefersReducedMotion);
  const figureRef = useRef<AgentFigure | null>(null);
  const ready = useEffectEvent(onReady);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- without a scene to wait for, the tour can show at once
  useEffect(() => {
    if (still) ready();
  }, [still]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- it is here and nowhere else meanwhile
  useEffect(() => {
    setAgentFigureGuided("away");
    return () => setAgentFigureGuided(null);
  }, []);
  return (
    <div data-tour-figure="" aria-hidden className="relative mb-4 h-44 overflow-hidden rounded-xl">
      {still ? (
        <span className="grid h-full place-items-center">
          <AgentGlyph mood="awake" filled className="size-24 text-primary" />
        </span>
      ) : (
        <div
          className="absolute bottom-1 left-1/2 origin-bottom"
          style={{
            width: GUIDE_FIGURE.width,
            height: GUIDE_FIGURE.height,
            transform: `translateX(-50%) scale(${FIGURE_SCALE})`,
          }}
        >
          <AgentFigureCanvas
            mood="awake"
            shrunk={false}
            held={false}
            sign={NO_SIGN}
            height={GUIDE_FIGURE.height}
            icon={GUIDE_FIGURE_ICON}
            figureRef={figureRef}
            startShrink={0}
            onReady={onReady}
            onShrink={() => {}}
            onUnavailable={() => setStill(true)}
          />
        </div>
      )}
    </div>
  );
}

/** The tour waits at the top for the user to see to what came up. */
function Aside(props: {
  /** A card still waits for the user. */
  readonly waits: boolean;
  readonly onContinue: () => void;
  readonly onEnd: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  return createPortal(
    <section
      aria-label={gt`Tour`}
      data-fwai-tour="aside"
      className="fixed top-14 left-1/2 z-40 -translate-x-1/2 flex items-center gap-1 rounded-xl border bg-popover p-1.5 text-sm text-popover-foreground shadow-lg [-webkit-app-region:no-drag]"
    >
      <Button size="sm" disabled={props.waits} onClick={props.onContinue}>
        {m(FWAI_BOT_TOUR.continue)}
      </Button>
      <Button size="icon-sm" variant="ghost" aria-label={gt`Close`} onClick={props.onEnd}>
        <XIcon />
      </Button>
    </section>,
    document.body,
  );
}
