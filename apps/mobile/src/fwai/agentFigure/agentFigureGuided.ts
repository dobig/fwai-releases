// fwai: while its guide shows, the figure is there and nowhere else. `returning`: it is on its way
// back, so the one on the home page gets ready out of sight.
import { useSyncExternalStore } from "react";

type Guided = "away" | "returning" | null;

/** Where the home page's figure stands: its middle and feet, in window points. */
export interface AgentFigureHome {
  readonly x: number;
  readonly bottom: number;
  /** The canvas's height, and its icon's size and middle above the feet. */
  readonly height: number;
  readonly icon: { readonly size: number; readonly centerFromBottom: number };
  /** Whether it is its icon now, and whether it stays one. */
  readonly flat: boolean;
  readonly staysFlat: boolean;
  readonly seated: boolean;
}

let guided: Guided = null;
let home: AgentFigureHome | null = null;
let onBack: (() => void) | null = null;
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

export const noteAgentFigureHome = (next: AgentFigureHome) => void (home = next);
export const readAgentFigureHome = () => home;

/** The home page's figure is drawn, so the guide's may go. */
export const agentFigureIsBack = () => onBack?.();
export const agentFigureBack = () => new Promise<void>((resolve) => (onBack = resolve));
