// fwai: a list that reorders under the reader keeps what they look at where it is.
import { useLayoutEffect, useRef } from "react";

import { observeResize } from "../../lib/observeResize";

type Places = ReadonlyMap<string, number>;

/**
 * How far the rows the reader sees went, by where each was and is. Most go together when one is
 * added, taken away or moved, so the way most of them went is the list's, not that of the few that
 * changed places; of equals the one higher up decides.
 */
export function shiftOfRows(before: Places, after: Places): number {
  const votes = new Map<number, number>();
  for (const [key, top] of before) {
    const now = after.get(key);
    if (now === undefined) continue;
    const shift = Math.round(now - top);
    votes.set(shift, (votes.get(shift) ?? 0) + 1);
  }
  let winner = 0;
  let most = 0;
  for (const [shift, count] of votes) if (count > most) [winner, most] = [shift, count];
  return winner;
}

const viewportOf = (list: HTMLElement) =>
  list.closest<HTMLElement>("[data-slot=scroll-area-viewport]");

/** Where the rows on screen are in the list, however far it is scrolled. */
function visibleRows(list: HTMLElement, viewport: HTMLElement): Places {
  const frame = viewport.getBoundingClientRect();
  const places = new Map<string, number>();
  for (const row of list.querySelectorAll<HTMLElement>("[data-job-row]")) {
    const { top, bottom } = row.getBoundingClientRect();
    // They come from top to bottom, so nothing after this one is on screen.
    if (top >= frame.bottom) break;
    if (bottom > frame.top) places.set(row.dataset.jobRow!, top - frame.top + viewport.scrollTop);
  }
  return places;
}

function placesNow(list: HTMLElement, viewport: HTMLElement, keys: Iterable<string>): Places {
  const { top } = viewport.getBoundingClientRect();
  const places = new Map<string, number>();
  for (const key of keys) {
    const row = list.querySelector(`[data-job-row="${CSS.escape(key)}"]`);
    if (row !== null) places.set(key, row.getBoundingClientRect().top - top + viewport.scrollTop);
  }
  return places;
}

/**
 * Holds the rows of the returned list still while `rows` changes under them. What the user opens or
 * folds is not a change of `rows`, so it moves things as usual, and at the very top new rows show.
 */
export function useKeptScroll(rows: unknown) {
  const list = useRef<HTMLDivElement>(null);
  const shown = useRef(rows);
  const seen = useRef<Places>(new Map());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves the viewport by as much as the rows moved, before the browser paints them
  useLayoutEffect(() => {
    if (shown.current === rows) return;
    shown.current = rows;
    const viewport = list.current && viewportOf(list.current);
    if (!list.current || !viewport) return;
    if (viewport.scrollTop > 0) {
      const places = placesNow(list.current, viewport, seen.current.keys());
      viewport.scrollTop += shiftOfRows(seen.current, places);
    }
    seen.current = visibleRows(list.current, viewport);
  }, [rows]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- remembers where the rows on screen are after a scroll or a fold, for the next change
  useLayoutEffect(() => {
    const element = list.current;
    const viewport = element && viewportOf(element);
    if (!element || !viewport) return;
    const view = element.ownerDocument.defaultView!;
    let frame: number | null = null;
    // A scroll fires many times a frame, and measuring hundreds of rows takes a while.
    const later = () => {
      if (frame !== null) return;
      frame = view.requestAnimationFrame(() => {
        frame = null;
        seen.current = visibleRows(element, viewport);
      });
    };
    later();
    viewport.addEventListener("scroll", later, { passive: true });
    const unobserve = observeResize(element, later);
    return () => {
      viewport.removeEventListener("scroll", later);
      unobserve();
      if (frame !== null) view.cancelAnimationFrame(frame);
    };
  }, []);
  return list;
}
