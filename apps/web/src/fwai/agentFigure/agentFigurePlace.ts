// fwai: where the personal agent's figure is: floating over the app at a spot the user drags it
// to, or hidden among the chat header's buttons. It flies between the two. In its own conversation it
// is always in the header first, whatever the user chose for the other pages.
import type { AgentFigureMode, AgentFigurePlace } from "@t3tools/client-runtime/fwai/agent-figure";
import { isPersonalAgentWindowThreadId } from "@t3tools/client-runtime/fwai/personal-agent-threads";
import { useLocation, useParams } from "@tanstack/react-router";
import { useLayoutEffect, useSyncExternalStore } from "react";

import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";

export const useAgentFigureMode = (): AgentFigureMode =>
  useClientSettings((settings) => settings.fwaiAgentFigureMode);

export const useAgentFigurePlace = (): AgentFigurePlace =>
  useClientSettings((settings) => settings.fwaiAgentFigurePlace);

export const setAgentFigureMode = (fwaiAgentFigureMode: AgentFigureMode) =>
  void updateClientSettings({ fwaiAgentFigureMode });

/** What the user saw leave; the figure at its new place starts from there, if it comes at once. */
let left: { readonly from: DOMRect; readonly at: number } | null = null;
const ARRIVES_WITHIN_MS = 1500;
/** One that was here for less was not seen to leave. */
const SEEN_AFTER_MS = 400;
const leave = (from: Element | null | undefined) => {
  left = from ? { from: from.getBoundingClientRect(), at: performance.now() } : null;
};

export function setAgentFigurePlace(fwaiAgentFigurePlace: AgentFigurePlace): void {
  void updateClientSettings({ fwaiAgentFigurePlace });
}

/** Called out of the header in its own conversation, until the user leaves that. */
let calledOut = false;
const listeners = new Set<() => void>();
const setCalledOut = (next: boolean) => {
  if (calledOut === next) return;
  calledOut = next;
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const isCalledOut = () => calledOut;

/** Where it is on this page, and how the user moves it from what they press here. */
export function useAgentFigureHere() {
  const chosen = useAgentFigurePlace();
  const inConversation = useAgentConversationOpen();
  const out = useSyncExternalStore(subscribe, isCalledOut);
  const place: AgentFigurePlace = inConversation ? (out ? "float" : "bar") : chosen;
  return {
    inConversation,
    place,
    move: (next: AgentFigurePlace, from: Element | null) => {
      leave(from);
      if (inConversation) setCalledOut(next === "float");
      else setAgentFigurePlace(next);
    },
  };
}

/** Leaving its conversation puts it back in the header there for the next time. */
export function useAgentFigureStaysIn(inConversation: boolean): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the page is the router's; the figure is called out for one visit of it
  useLayoutEffect(() => {
    if (inConversation) return () => setCalledOut(false);
  }, [inConversation]);
}

/** Opening or leaving its conversation takes this one away: the other one starts from here. */
export function useAgentFigureLeaves(ref: { readonly current: Element | null }, on: boolean): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the element as it leaves the page
  useLayoutEffect(() => {
    const element = ref.current;
    if (!on || element === null) return;
    const since = performance.now();
    return () => {
      if (performance.now() - since < SEEN_AFTER_MS) return;
      if (left === null || performance.now() - left.at > ARRIVES_WITHIN_MS) leave(element);
    };
  }, [on, ref]);
}

export const prefersReducedMotion = () =>
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Ref for the figure at its new place: plays the flight from where it left, once. */
export function arriveAgentFigure(element: HTMLElement | null): void {
  if (element === null || left === null) return;
  const { at, from } = left;
  left = null;
  if (performance.now() - at > ARRIVES_WITHIN_MS) return;
  const to = element.getBoundingClientRect();
  if (prefersReducedMotion() || to.width === 0 || from.width === 0) return;
  const x = from.x + from.width / 2 - to.x - to.width / 2;
  const y = from.y + from.height / 2 - to.y - to.height / 2;
  element.animate(
    [{ translate: `${x}px ${y}px`, scale: String(from.width / to.width), opacity: 0.5 }, {}],
    { duration: 420, easing: "cubic-bezier(.4,0,.2,1)" },
  );
}

/** Whether the page shows the agent's own conversation, where its messages carry its face. */
function useAgentConversationOpen(): boolean {
  return useParams({
    strict: false,
    select: (params) =>
      typeof params.threadId === "string" && isPersonalAgentWindowThreadId(params.threadId),
  });
}

/** The app's first page, on its way to the conversation it opens with: the figure waits for that. */
export const useAgentFigureOpening = () =>
  useLocation({ select: (location) => location.pathname === "/" });

/** The canvas's distance from the window's right and bottom edges, in pixels. */
export interface AgentFigureSpot {
  readonly right: number;
  readonly bottom: number;
}
const SPOT_KEY = "fwai:agent-figure-spot";
const DEFAULT_SPOT: AgentFigureSpot = { right: 8, bottom: 148 };

export function readAgentFigureSpot(): AgentFigureSpot {
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(SPOT_KEY) ?? "null");
    if (
      typeof saved === "object" &&
      saved !== null &&
      "right" in saved &&
      "bottom" in saved &&
      typeof saved.right === "number" &&
      typeof saved.bottom === "number"
    ) {
      return { right: saved.right, bottom: saved.bottom };
    }
  } catch {
    // Unreadable or blocked storage: the figure starts in its corner.
  }
  return DEFAULT_SPOT;
}

export function saveAgentFigureSpot(spot: AgentFigureSpot): void {
  try {
    window.localStorage.setItem(SPOT_KEY, JSON.stringify(spot));
  } catch {
    // It stays where it was dropped until the app closes.
  }
}
