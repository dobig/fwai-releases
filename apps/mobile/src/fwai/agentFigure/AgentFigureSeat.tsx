// fwai: the new-chat button's place on the screen, which the figure sits on. The buttons are native
// and drawn by each platform's own bar, so an empty view of the same bounds reports it.
import { useEffect, useEffectEvent, useRef, useSyncExternalStore } from "react";
import { useWindowDimensions, View, type ViewInstance, type ViewStyle } from "react-native";

export interface AgentFigureSeatPlace {
  readonly centerX: number;
  readonly top: number;
  /** The bottom of what the button is placed in, which notices above it are measured from. */
  readonly floor: number;
}

const PAGE_TRANSITION_MS = 600;

let current: { readonly owner: object; readonly place: AgentFigureSeatPlace } | null = null;
const listeners = new Set<() => void>();
const publish = (next: typeof current) => {
  current = next;
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const read = () => current?.place ?? null;

let notice = 0;
/** How far above the bottom the list's notice ends, 0 without one; its buttons stay reachable. */
export function setAgentFigureNotice(clearance: number): void {
  if (notice === clearance) return;
  notice = clearance;
  for (const listener of listeners) listener();
}
const readNotice = () => notice;
export const useAgentFigureNotice = () => useSyncExternalStore(subscribe, readNotice);

export const useAgentFigureSeat = () => useSyncExternalStore(subscribe, read);

export function AgentFigureSeat(props: {
  /** Within a pane that ends at the window's right edge. */
  readonly style: Pick<ViewStyle, "height"> & {
    readonly right: number;
    readonly bottom: number;
    readonly width: number;
  };
  /** Where across the button it sits, from its left edge. */
  readonly across: number;
}) {
  const { across, style } = props;
  const view = useRef<ViewInstance>(null);
  const owner = useRef({});
  const window = useWindowDimensions();
  // Not the measured x: while the page slides in, that is a window's width off.
  const centerX = window.width - style.right - style.width * (1 - across);
  const measure = () =>
    view.current?.measureInWindow((_x, y, _width, height) => {
      if (height > 0) {
        publish({
          owner: owner.current,
          place: { centerX, top: y, floor: y + height + style.bottom },
        });
      }
    });
  const measureSettled = useEffectEvent((_centerX: number, _windowHeight: number) => measure());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a rotation, a wider button or the end of the page's own transition moves the button without giving this view a new layout
  useEffect(() => {
    measureSettled(centerX, window.height);
    const timer = setTimeout(() => measureSettled(centerX, window.height), PAGE_TRANSITION_MS);
    return () => clearTimeout(timer);
  }, [centerX, window.height]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the figure leaves the button when the button goes
  useEffect(() => {
    const mine = owner.current;
    return () => {
      if (current?.owner === mine) publish(null);
    };
  }, []);
  return (
    <View
      ref={view}
      collapsable={false}
      pointerEvents="none"
      onLayout={measure}
      style={[{ position: "absolute" }, style]}
    />
  );
}

/** The Android button, which draws its label beside its icon until the list scrolls. */
export function AndroidAgentFigureSeat(props: {
  readonly button: { readonly size: number; readonly wide: boolean } | null;
  readonly at: { readonly right?: number; readonly bottom: number };
}) {
  if (props.button === null) return null;
  const { size, wide } = props.button;
  return (
    <AgentFigureSeat
      across={wide ? 0.68 : 0.5}
      style={{
        right: props.at.right ?? 16,
        bottom: props.at.bottom,
        width: wide ? size * 2.3 : size,
        height: size,
      }}
    />
  );
}
