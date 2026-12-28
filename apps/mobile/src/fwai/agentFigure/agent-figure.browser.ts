// fwai: runs in the figure's WebView, built into a script string by scripts/generate-agent-figure.mts.
import {
  type AgentFigure,
  type AgentFigureState,
  createAgentFigure,
} from "@t3tools/client-runtime/fwai/agent-figure-scene";

import type { AgentFigureCommand, AgentFigureSetup } from "./agentFigureDocument";

declare global {
  interface Window {
    ReactNativeWebView: { postMessage: (message: string) => void };
  }
}

const post = (event: "whole" | "fading" | "flat" | "unavailable") =>
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- the native WebView bridge takes one string
  window.ReactNativeWebView.postMessage(event);

let figure: AgentFigure | null = null;

export function start(setup: AgentFigureSetup): void {
  const canvas = document.createElement("canvas");
  canvas.style.cssText = `position:fixed;inset:0;width:100vw;height:100vh`;
  document.body.append(canvas);
  let shown: "whole" | "fading" | "flat" = "flat";
  let last = 1;
  try {
    figure = createAgentFigure({
      canvas,
      height: setup.height,
      pixelRatio: window.devicePixelRatio,
      icon: setup.icon,
      color: setup.color,
      state: setup.state,
      startShrink: setup.startShrink ?? 1,
      reducedMotion: setup.reducedMotion,
      onShrink: (shrink) => {
        const gone = Math.max(0, Math.min(1, (shrink - 0.62) / 0.33));
        canvas.style.opacity = String(1 - gone);
        // The host fades its icon in while this fades out, and the other way round.
        const next = gone === 1 ? "flat" : gone > 0 && gone > last ? "fading" : "whole";
        last = gone;
        if (next === shown) return;
        shown = next;
        post(next);
      },
      onUnavailable: () => post("unavailable"),
    });
    if (setup.directed !== true) figure.greet();
  } catch {
    post("unavailable");
  }
}

export function run(command: AgentFigureCommand): void {
  if (command.type === "state") figure?.setState(command.state satisfies AgentFigureState);
  else if (command.type === "color") figure?.setColor(command.color);
  else if (command.type === "swing") figure?.swing(command.pixels);
  else if (command.type === "look") figure?.look(command.x, command.y);
  else figure?.greet();
}
