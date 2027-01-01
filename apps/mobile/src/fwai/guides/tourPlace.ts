// fwai: where the tour's bubble stands on the phone.
import type { Box } from "./tourSpots";

const GAP = 12;

export interface TourPlace {
  /** Lit up; nothing is without it. */
  readonly spot: Box | null;
  /** The bubble stays over this line. */
  readonly floor?: number;
}

/** iOS 26 draws a sheet smaller, this far from the screen's edges, until it is pulled up all the way. */
const FLOATS = 8;

/**
 * A box in a sheet on iOS as the screen has it. There React Native measures from the sheet's own
 * corner and at its full width; the sheet stands at the bottom, or in the middle where it is narrower.
 */
export function sheetToScreen(
  box: Box,
  sheet: { readonly width: number; readonly height: number },
  window: { readonly width: number; readonly height: number },
  ios: { readonly version: number; readonly safeTop: number },
): Box {
  const narrow = sheet.width < window.width - 1;
  const whole = sheet.height > window.height - ios.safeTop - 20;
  const edge = ios.version >= 26 && !narrow && !whole ? FLOATS : 0;
  const scale = (window.width - 2 * edge) / window.width;
  const left = narrow ? (window.width - sheet.width) / 2 : edge;
  const top = narrow
    ? (window.height - sheet.height) / 2
    : window.height - edge - sheet.height * scale;
  return {
    x: left + box.x * scale,
    y: top + box.y * scale,
    width: box.width * scale,
    height: box.height * scale,
  };
}

/**
 * The bubble's top. With nothing lit up, in the middle; beside what is to be pressed, under it where
 * there is room; otherwise at the bottom of what is lit up, over the composer if that is in it.
 */
export function bubbleTop(input: {
  readonly place: TourPlace;
  readonly press: boolean;
  readonly height: number;
  readonly safe: { readonly top: number; readonly bottom: number };
}): number {
  const { height, place, press, safe } = input;
  const highest = safe.top + GAP;
  const lowest = Math.max(highest, safe.bottom - GAP - height);
  const { spot } = place;
  if (spot === null) return Math.max(highest, (safe.top + safe.bottom - height) / 2);
  if (press) {
    const under = spot.y + spot.height + GAP;
    if (under <= lowest) return Math.max(highest, under);
    const over = spot.y - GAP - height;
    return over >= highest ? over : lowest;
  }
  const floor = Math.min(place.floor ?? Number.POSITIVE_INFINITY, spot.y + spot.height);
  return Math.max(highest, Math.min(lowest, floor - GAP - height));
}
