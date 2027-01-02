// fwai: where the tour's light falls and where its bubble stands beside it.
import type { TourOver, TourSide } from "./tourSteps";

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}
interface Size {
  readonly width: number;
  readonly height: number;
}

const GAP = 14;
const MARGIN = 12;
const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));

/** The first side with room for it; otherwise over what is lit up. */
export function bubblePlace(
  spot: Box | null,
  bubble: Size,
  view: Size,
  sides: ReadonlyArray<TourSide>,
  over: TourOver = "low",
  /** What it keeps clear of; what is lit up is in it. */
  clear: Box | null = spot,
): { readonly x: number; readonly y: number } {
  const right = view.width - bubble.width - MARGIN;
  const bottom = view.height - bubble.height - MARGIN;
  if (spot === null) return { x: (right + MARGIN) / 2, y: (bottom + MARGIN) / 2 };
  const wide = clear ?? spot;
  const beside = clamp(spot.y + spot.height / 2 - bubble.height / 2, MARGIN, bottom);
  const along = clamp(spot.x + spot.width / 2 - bubble.width / 2, MARGIN, right);
  const places = {
    left: { x: wide.x - GAP - bubble.width, y: beside },
    right: { x: wide.x + wide.width + GAP, y: beside },
    top: { x: along, y: wide.y - GAP - bubble.height },
    bottom: { x: along, y: wide.y + wide.height + GAP },
  };
  const fits = ({ x, y }: { readonly x: number; readonly y: number }) =>
    x >= MARGIN && x <= right && y >= MARGIN && y <= bottom;
  const side = sides.find((one) => fits(places[one]));
  if (side !== undefined) return places[side];
  return {
    x: over === "low-start" ? clamp(spot.x + GAP, MARGIN, right) : along,
    y: over === "middle" ? beside : Math.max(MARGIN, bottom),
  };
}

/** What of `selector` can be seen; null when nothing can. */
export function findShown(selector: string): HTMLElement | null {
  for (const element of document.querySelectorAll<HTMLElement>(selector)) {
    if (element.closest("[data-ending-style], [data-closed], [inert]") !== null) continue;
    const { width, height } = element.getBoundingClientRect();
    if (width > 0 && height > 0 && element.checkVisibility()) return element;
  }
  return null;
}

/** Around all of `selector`, as wide as `within`, inside the window. */
export function boxOf(selector: string, within?: string): Box | null {
  const boxes = selector.split(", ").flatMap((one) => {
    const element = findShown(one);
    return element === null ? [] : [element.getBoundingClientRect()];
  });
  if (boxes.length === 0) return null;
  const width = within === undefined ? undefined : findShown(within)?.getBoundingClientRect();
  const left = width?.left ?? Math.min(...boxes.map((box) => box.left));
  const right = width?.right ?? Math.max(...boxes.map((box) => box.right));
  const top = Math.min(...boxes.map((box) => box.top));
  const bottom = Math.max(...boxes.map((box) => box.bottom));
  const x = Math.max(0, left);
  const y = Math.max(0, top);
  return {
    x,
    y,
    width: Math.min(window.innerWidth, right) - x,
    height: Math.min(window.innerHeight, bottom) - y,
  };
}

/** Scrolls only the list it is in: `scrollIntoView` would also move the layout around it. */
export function scrollToShow(selector: string): void {
  const element = findShown(selector);
  const list = element?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
  if (element === null || !list) return;
  const box = element.getBoundingClientRect();
  const seen = list.getBoundingClientRect();
  if (box.bottom > seen.bottom)
    list.scrollTop += Math.min(box.bottom - seen.bottom, box.top - seen.top);
  else if (box.top < seen.top) list.scrollTop -= seen.top - box.top;
}
