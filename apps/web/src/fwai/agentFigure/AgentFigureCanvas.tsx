// fwai: the 3D figure. Its code loads when it first shows, and the flat icon stands in until then.
import type { AgentFigureMood } from "@t3tools/client-runtime/fwai/agent-figure";
import type { AgentFigure } from "@t3tools/client-runtime/fwai/agent-figure-scene";
import { AGENT_FIGURE_FRAME } from "@t3tools/client-runtime/fwai/agent-figure-glyph";
import { useEffect, useRef, useState } from "react";

import { subscribeRenderedAppearance } from "../../hooks/useTheme";
import { prefersReducedMotion } from "./agentFigurePlace";
import type { AgentUnreadSign } from "./agentUnreadSign";

const loadScene = () => import("@t3tools/client-runtime/fwai/agent-figure-scene");

/** The theme's primary colour as sRGB, whatever notation the theme wrote it in. */
function primaryColor(): readonly [number, number, number] {
  const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  if (context === null) return [0.11, 0.31, 0.85];
  context.fillStyle = "#1b4ed8";
  context.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--primary");
  context.fillRect(0, 0, 1, 1);
  const [red = 0, green = 0, blue = 0] = context.getImageData(0, 0, 1, 1).data;
  return [red / 255, green / 255, blue / 255];
}

const toward = (pointer: number, center: number) =>
  Math.max(-1, Math.min(1, (pointer - center) / 260));

export function AgentFigureCanvas(props: {
  readonly mood: AgentFigureMood;
  readonly shrunk: boolean;
  readonly held: boolean;
  readonly sign: AgentUnreadSign;
  readonly height: number;
  readonly icon: { readonly size: number; readonly centerFromBottom: number };
  readonly figureRef: { current: AgentFigure | null };
  /** 0 starts it whole, where a figure already stood; otherwise it grows out of its icon. */
  readonly startShrink?: 0 | 1;
  /** Its host says where it looks and when it greets, not the pointer. */
  readonly directed?: boolean;
  readonly onReady?: () => void;
  /** 0 is the whole figure, 1 is gone into the icon. */
  readonly onShrink: (shrink: number) => void;
  readonly onUnavailable: () => void;
}) {
  const { directed = false, figureRef, height, held, icon, mood, onShrink, onUnavailable } = props;
  const { onReady, shrunk } = props;
  const { arriving, lit } = props.sign;
  const [startShrink] = useState(props.startShrink ?? 1);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const state = { mood, shrunk, held, seated: false, lit, arriving };
  const latest = useRef({ state, onReady, onShrink, onUnavailable });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the render's values to the WebGL scene, which draws outside React
  useEffect(() => {
    latest.current = {
      state: { mood, shrunk, held, seated: false, lit, arriving },
      onReady,
      onShrink,
      onUnavailable,
    };
    figureRef.current?.setState(latest.current.state);
  }, [arriving, figureRef, held, lit, mood, onReady, onShrink, onUnavailable, shrunk]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the WebGL scene for as long as its canvas is on the page
  useEffect(() => {
    let gone = false;
    let figure: AgentFigure | null = null;
    const look = (event: PointerEvent) => {
      const box = canvasRef.current?.getBoundingClientRect();
      if (box === undefined) return;
      figure?.look(
        toward(event.clientX, box.x + box.width / 2),
        toward(event.clientY, box.bottom - height * 0.6),
      );
    };
    const recolor = () => figure?.setColor(primaryColor());
    const stopFollowingTheme = subscribeRenderedAppearance(() => requestAnimationFrame(recolor));
    if (!directed) window.addEventListener("pointermove", look, { passive: true });
    void loadScene()
      .then(({ createAgentFigure }) => {
        const canvas = canvasRef.current;
        if (gone || canvas === null) return;
        figure = createAgentFigure({
          canvas,
          height,
          pixelRatio: window.devicePixelRatio,
          icon,
          color: primaryColor(),
          state: latest.current.state,
          startShrink,
          reducedMotion: prefersReducedMotion(),
          onShrink: (shrink) => latest.current.onShrink(shrink),
          onUnavailable: () => latest.current.onUnavailable(),
        });
        figureRef.current = figure;
        if (!directed) figure.greet();
        latest.current.onReady?.();
      })
      .catch(() => {
        if (!gone) latest.current.onUnavailable();
      });
    return () => {
      gone = true;
      figureRef.current = null;
      stopFollowingTheme();
      window.removeEventListener("pointermove", look);
      figure?.dispose();
    };
  }, [directed, figureRef, height, icon, startShrink]);
  return (
    <canvas
      ref={canvasRef}
      aria-hidden
      className="absolute inset-x-0 bottom-0 w-full"
      style={{ height: height * (1 + AGENT_FIGURE_FRAME.headroom) }}
    />
  );
}
