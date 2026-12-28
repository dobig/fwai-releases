// fwai: while its guide shows, the figure is there and nowhere else. `returning`: it is on its way
// back, so the one over the app gets ready out of sight.
import { useSyncExternalStore } from "react";

type Guided = "away" | "returning" | null;

let guided: Guided = null;
const listeners = new Set<() => void>();

export function setAgentFigureGuided(next: Guided): void {
  if (guided === next) return;
  guided = next;
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const read = () => guided;

export const useAgentFigureGuided = (): Guided => useSyncExternalStore(subscribe, read);

export interface AgentFigureSeen {
  readonly whole: boolean;
  readonly box: DOMRect;
}

const seen = (element: Element | null | undefined, whole: boolean): AgentFigureSeen | null => {
  const box = element?.getBoundingClientRect();
  return box === undefined || box.width === 0 ? null : { whole, box };
};

/** Its icon in the chat header, where its own conversation has it. */
export const findAgentHeaderIcon = () =>
  seen(document.querySelector("[data-fwai-agent-header-icon]"), false);

/** The figure over the app, whole or as its icon. */
export function findFloatingAgentFigure(): AgentFigureSeen | null {
  const figure = document.querySelector("[data-fwai-agent-figure]");
  if (figure === null) return null;
  return figure.getAttribute("data-fwai-agent-figure") === "figure"
    ? seen(figure, true)
    : seen(figure.querySelector("[data-fwai-agent-icon]"), false);
}

/** Where the user sees it now, or null where it is nowhere. */
export const findAgentFigure = () => findFloatingAgentFigure() ?? findAgentHeaderIcon();
