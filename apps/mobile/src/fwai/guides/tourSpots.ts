// fwai: where the things the tour of fwai Bot's window speaks of are on the phone's screen, and which
// step it is at, for the workbench to light up what the step names.
import { useEffect, useSyncExternalStore } from "react";
import { Platform, type ViewInstance } from "react-native";

export type TourStepId = "meet" | "chat" | "open" | "workbench" | "job" | "details";

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Views that tell where they are. `composer` is the edge over it, and has no height of its own. */
type SpotName = "composer" | "workbench" | "job" | "details";
const views = new Map<SpotName, ViewInstance>();

const refs = new Map<SpotName, (view: ViewInstance | null) => (() => void) | undefined>();
/** The `ref` of what is lit up; the same function each time, so a render does not detach it. */
export function tourSpot(name: SpotName) {
  const known = refs.get(name);
  if (known !== undefined) return known;
  const ref = (view: ViewInstance | null) => {
    if (view === null) return;
    views.set(name, view);
    return () => {
      // The next window may have mounted before this one went.
      if (views.get(name) === view) views.delete(name);
    };
  };
  refs.set(name, ref);
  return ref;
}

export const measureTourSpot = (name: SpotName) =>
  new Promise<Box | null>((resolve) => {
    const view = views.get(name);
    if (view === undefined) return resolve(null);
    view.measureInWindow((x, y, width, height) => resolve({ x, y, width, height }));
  });

/** What stands between the workbench's button and the end of the window's bar. */
export interface WorkbenchButton {
  readonly after: number;
}
let button: WorkbenchButton | null = null;
export const workbenchButtonNow = () => button;
export function useNoteWorkbenchButton(shown: boolean, after: { files: boolean; menu: boolean }) {
  // UIKit lays the actions out from the end, before the menus; Android from the start.
  const count = Platform.OS === "ios" ? (after.files ? 1 : 0) : after.menu ? 1 : 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the tour, outside this tree, where the bar's button is: the bar is native and cannot be measured
  useEffect(() => {
    if (!shown) return;
    const noted = { after: count };
    button = noted;
    return () => {
      if (button === noted) button = null;
    };
  }, [count, shown]);
}

let step: TourStepId | null = null;
const listeners = new Set<() => void>();
export function setTourStep(next: TourStepId | null): void {
  if (step === next) return;
  step = next;
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const read = () => step;
/** Null while no tour is on screen. */
export const useTourStep = (): TourStepId | null => useSyncExternalStore(subscribe, read);
/** Room under a sheet's content, so all of it can be scrolled out from behind the bubble. */
export const useTourRoom = (): number => (useTourStep() === null ? 0 : 200);
