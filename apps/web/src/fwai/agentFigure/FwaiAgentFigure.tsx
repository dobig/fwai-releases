// fwai: the personal agent as a figure over the app. It is the way into the agent's conversation in
// both modes, says whether the agent is at work or has something for the user, and is gone while
// the agent is off or its conversation is open.
import { useAtomValue } from "@effect/atom-react";
import { AGENT_FIGURE_REST_MS, agentFigureMood } from "@t3tools/client-runtime/fwai/agent-figure";
import type { AgentFigure } from "@t3tools/client-runtime/fwai/agent-figure-scene";
import { AGENT_FIGURE_MENU } from "@t3tools/client-runtime/fwai/guides/fwaiBotGuide";
import { useRouter } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import {
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  useEffect,
  useRef,
  useState,
} from "react";

import { openPersonalAgent } from "../../components/personalAgent/openPersonalAgent";
import { usePersonalAgentToggle } from "../../components/personalAgent/usePersonalAgentToggle";
import { toastManager } from "../../components/ui/toast";
import { contextMenuSourceOf, openContextMenuFromKeyboard } from "../../contextMenuSource";
import { cn } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import { agentWorkingAtom, personalAgent } from "../../state/personalAgent";
import { AgentFigureCanvas } from "./AgentFigureCanvas";
import { useAgentFigureGuided } from "./agentFigureGuided";
import { AgentUnreadIcon } from "./AgentUnreadIcon";
import {
  useAgentArrivalsSeen,
  useAgentFigureName,
  useAgentUnreadSign,
  useFollowAgentUnread,
} from "./agentUnreadSign";
import {
  type AgentFigureSpot,
  arriveAgentFigure,
  readAgentFigureSpot,
  saveAgentFigureSpot,
  setAgentFigureMode,
  useAgentFigureHere,
  useAgentFigureLeaves,
  useAgentFigureMode,
  useAgentFigureOpening,
  useAgentFigureStaysIn,
} from "./agentFigurePlace";

const SIZE = { width: 150, height: 160 };
const ICON_SIZE = 52;
/** The head fills this much of the icon's square, and its middle is this far up the canvas. */
const ICON = { size: ICON_SIZE * 0.83, centerFromBottom: ICON_SIZE * 0.45 } as const;
const DRAG_STARTS_AT = 5;
const KEY_STEPS: Readonly<Record<string, readonly [right: number, bottom: number]>> = {
  ArrowLeft: [16, 0],
  ArrowRight: [-16, 0],
  ArrowUp: [0, 16],
  ArrowDown: [0, -16],
};

/** Part of the empty canvas may leave the window, never the figure itself. */
const inWindow = ({ right, bottom }: AgentFigureSpot): AgentFigureSpot => ({
  right: Math.max(-36, Math.min(window.innerWidth - SIZE.width + 36, right)),
  bottom: Math.max(0, Math.min(window.innerHeight - SIZE.height, bottom)),
});

const place = (element: HTMLElement | null, { right, bottom }: AgentFigureSpot) => {
  if (element === null) return;
  element.style.right = `min(${right}px, calc(100vw - ${SIZE.width - 36}px))`;
  element.style.bottom = `min(${bottom}px, calc(100vh - ${SIZE.height}px))`;
};

export function FwaiAgentFigure() {
  const gt = useGT();
  const { agent } = useAtomValue(personalAgent.stateValueAtom);
  const { inConversation, place } = useAgentFigureHere();
  useAgentFigureStaysIn(inConversation);
  const opening = useAgentFigureOpening();
  // Held here, not in the figure: turning the agent off takes the figure away, not the way back.
  const toggle = usePersonalAgentToggle();
  const guided = useAgentFigureGuided();
  useFollowAgentUnread();
  useAgentArrivalsSeen(inConversation || guided !== null);
  if (agent === null || place !== "float" || opening || guided === "away") return null;
  const turnOff = async () => {
    await toggle.set(false);
    toastManager.add({
      type: "info",
      title: gt`fwai Bot turned off`,
      actionProps: { children: gt`Undo`, onClick: () => void toggle.set(true) },
    });
  };
  return <FloatingFigure returning={guided === "returning"} onTurnOff={() => void turnOff()} />;
}

function FloatingFigure({
  returning,
  onTurnOff,
}: {
  /** Its guide is bringing it back here: ready, whole, but not to be seen yet. */
  readonly returning: boolean;
  readonly onTurnOff: () => void;
}) {
  const router = useRouter();
  const m = useMessages();
  const mode = useAgentFigureMode();
  const { inConversation, move } = useAgentFigureHere();
  const [startShrink] = useState<0 | 1>(returning && mode === "live" ? 0 : 1);
  const working = useAtomValue(agentWorkingAtom);
  // It rests when nothing has touched it since; a touch, new work or an arrival counts one up.
  const [touches, setTouches] = useState(0);
  const [restedAfter, setRestedAfter] = useState(-1);
  const rested = restedAfter === touches;
  const touch = () => setTouches((count) => count + 1);
  const sign = useAgentUnreadSign(touch);
  const name = useAgentFigureName();
  const [near, setNear] = useState(false);
  const [held, setHeld] = useState(false);
  const [flat, setFlat] = useState(startShrink === 1);
  const [unavailable, setUnavailable] = useState(false);
  const [spot] = useState(() => inWindow(readAgentFigureSpot()));
  const spotRef = useRef(spot);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const iconRef = useRef<HTMLSpanElement>(null);
  const bodyRef = useRef<HTMLSpanElement>(null);
  const figureRef = useRef<AgentFigure | null>(null);
  useAgentFigureLeaves(rootRef, !inConversation);
  const drag = useRef<{
    readonly startX: number;
    readonly startY: number;
    readonly from: AgentFigureSpot;
    lastX: number;
    moved: boolean;
  } | null>(null);
  const justDragged = useRef(false);

  if (working && rested) touch();
  const busy = working || near || held;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer: it falls asleep after three minutes with nothing going on
  useEffect(() => {
    if (busy) return;
    const timer = setTimeout(() => setRestedAfter(touches), AGENT_FIGURE_REST_MS);
    return () => clearTimeout(timer);
  }, [busy, touches]);

  const mood = agentFigureMood({ working, rested });
  const shrunk = mode === "static" || rested;
  const live = !unavailable && (mode === "live" || !flat);
  const [onShrink] = useState(() => (shrink: number) => {
    const icon = Math.max(0, Math.min(1, (shrink - 0.62) / 0.33));
    if (iconRef.current) iconRef.current.style.opacity = String(icon);
    if (bodyRef.current) bodyRef.current.style.opacity = String(1 - icon);
    setFlat(shrink === 1);
  });
  const [onUnavailable] = useState(() => () => {
    setUnavailable(true);
    setFlat(true);
    if (iconRef.current) iconRef.current.style.opacity = "1";
  });

  const moveTo = (next: AgentFigureSpot) => {
    spotRef.current = inWindow(next);
    place(rootRef.current, spotRef.current);
  };
  const onPointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    justDragged.current = false;
    drag.current = {
      startX: event.clientX,
      startY: event.clientY,
      from: spotRef.current,
      lastX: event.clientX,
      moved: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    touch();
  };
  const onPointerMove = (event: PointerEvent<HTMLButtonElement>) => {
    const current = drag.current;
    if (current === null) return;
    const x = event.clientX - current.startX;
    const y = event.clientY - current.startY;
    if (!current.moved) {
      if (Math.hypot(x, y) < DRAG_STARTS_AT) return;
      current.moved = true;
      setHeld(true);
    }
    figureRef.current?.swing(event.clientX - current.lastX);
    current.lastX = event.clientX;
    moveTo({ right: current.from.right - x, bottom: current.from.bottom - y });
  };
  const endDrag = () => {
    if (drag.current?.moved) {
      justDragged.current = true;
      saveAgentFigureSpot(spotRef.current);
      setHeld(false);
      touch();
    }
    drag.current = null;
  };
  const onClick = () => {
    if (justDragged.current) {
      justDragged.current = false;
      return;
    }
    if (inConversation) hide();
    else void openPersonalAgent(router);
  };
  const hide = () => move("bar", (flat ? iconRef : bodyRef).current);
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    openContextMenuFromKeyboard(event);
    const step = KEY_STEPS[event.key];
    if (step === undefined) return;
    event.preventDefault();
    moveTo({ right: spotRef.current.right + step[0], bottom: spotRef.current.bottom + step[1] });
    saveAgentFigureSpot(spotRef.current);
    touch();
  };
  const onContextMenu = async (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    const choice = await readLocalApi()?.contextMenu.show(
      [
        mode === "live"
          ? { id: "static" as const, label: m(AGENT_FIGURE_MENU.still) }
          : { id: "live" as const, label: m(AGENT_FIGURE_MENU.animated) },
        { id: "hide" as const, label: m(AGENT_FIGURE_MENU.shrink) },
        { id: "settings" as const, label: m(AGENT_FIGURE_MENU.settings) },
        { id: "off" as const, label: m(AGENT_FIGURE_MENU.off) },
      ],
      { x: event.clientX, y: event.clientY },
      contextMenuSourceOf(event),
    );
    if (choice === "static" || choice === "live") {
      touch();
      setAgentFigureMode(choice);
    } else if (choice === "hide") {
      hide();
    } else if (choice === "settings") {
      void router.navigate({ to: "/settings/agent" });
    } else if (choice === "off") {
      onTurnOff();
    }
  };

  return (
    <div
      ref={(element) => {
        rootRef.current = element;
        place(element, spotRef.current);
        arriveAgentFigure(element);
      }}
      data-fwai-agent-figure={flat ? "icon" : "figure"}
      className={cn(
        "pointer-events-none fixed z-30 h-40 w-[150px] select-none",
        returning && "invisible",
      )}
    >
      <span ref={bodyRef} className="absolute inset-0">
        {live ? (
          <AgentFigureCanvas
            mood={mood}
            shrunk={shrunk}
            held={held}
            sign={sign}
            height={SIZE.height}
            icon={ICON}
            figureRef={figureRef}
            startShrink={startShrink}
            onShrink={onShrink}
            onUnavailable={onUnavailable}
          />
        ) : null}
      </span>
      <span
        ref={iconRef}
        data-fwai-agent-icon=""
        className="absolute bottom-0 left-1/2 size-13 -translate-x-1/2 text-primary drop-shadow-md"
      >
        <AgentUnreadIcon mood={mood} sign={sign} />
      </span>
      <button
        type="button"
        aria-label={name}
        className={cn(
          "pointer-events-auto absolute bottom-0 left-1/2 -translate-x-1/2 cursor-grab touch-none rounded-3xl outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset active:cursor-grabbing",
          flat ? "size-13" : "h-36 w-24",
        )}
        onPointerEnter={(event) => {
          if (event.pointerType !== "mouse") return;
          setNear(true);
          touch();
        }}
        onPointerLeave={() => setNear(false)}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onClick={onClick}
        onKeyDown={onKeyDown}
        onContextMenu={(event) => void onContextMenu(event)}
      />
    </div>
  );
}
