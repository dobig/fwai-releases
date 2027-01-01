// fwai: the tour over the app: dark but for what the step speaks of, with a bubble beside it. Only
// the bubble and what the step has the user press can be reached, by pointer and by keyboard.
import { useMessages } from "gt-react";
import { type ReactNode, useEffect, useEffectEvent, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { cn } from "../../lib/utils";
import { type Box, boxOf, bubblePlace, findShown, scrollToShow } from "./tourPlace";
import type { TourStep } from "./tourSteps";

/** How long what a step speaks of may be away before it is brought back. */
const BRING_AGAIN_MS = 500;
const SPOT_ROOM = 4;
const POINTER_EVENTS = ["pointerdown", "mousedown", "click", "dblclick", "auxclick"] as const;
const FOCUSABLE =
  'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), [tabindex="0"]';

interface Place {
  readonly spot: Box | null;
  /** Where the pointer gets through. */
  readonly open: Box | null;
  readonly bubble: { readonly x: number; readonly y: number };
  readonly parts: ReadonlyArray<Box>;
}

const around = (box: Box | null, room = SPOT_ROOM): Box | null =>
  box === null
    ? null
    : {
        x: box.x - room,
        y: box.y - room,
        width: box.width + 2 * room,
        height: box.height + 2 * room,
      };

const holeIn = ({ x, y, width, height }: Box) =>
  `polygon(evenodd, 0 0, 100% 0, 100% 100%, 0 100%, 0 0, ${x}px ${y}px, ${x + width}px ${y}px, ${x + width}px ${y + height}px, ${x}px ${y + height}px, ${x}px ${y}px)`;

export function TourLayer(props: {
  readonly step: TourStep;
  readonly shown: boolean;
  readonly onBring: () => void;
  readonly onEscape: () => void;
  /** Over the words. */
  readonly picture?: ReactNode;
  readonly footer: ReactNode;
}) {
  const { onBring, onEscape, picture, shown, step } = props;
  const m = useMessages();
  const titleId = useId();
  const textId = useId();
  const layer = useRef<HTMLDivElement>(null);
  const bubble = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<Place | null>(null);
  const [settled, setSettled] = useState(false);

  const bring = useEffectEvent(onBring);
  const escape = useEffectEvent(onEscape);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows on each frame where the app has what the step speaks of: panels slide, lists scroll and the window is resized
  useEffect(() => {
    if (!shown) return;
    let frame = 0;
    let last = "";
    let broughtAt = Number.NEGATIVE_INFINITY;
    let scrolled = false;
    const look = (now: number) => {
      frame = requestAnimationFrame(look);
      if (bubble.current === null) return;
      const spot = step.spot === undefined ? null : boxOf(step.spot, step.within);
      if (step.spot !== undefined && spot === null && now - broughtAt > BRING_AGAIN_MS) {
        broughtAt = now;
        scrolled = false;
        bring();
      }
      if (spot !== null && !scrolled) {
        scrolled = true;
        scrollToShow(step.tries?.part ?? step.spot!);
      }
      // A popup is lit up to its edge: around it is only its blurred backdrop.
      const lit = around(spot, step.over === "low-start" ? 0 : SPOT_ROOM);
      const open = step.press ?? step.tries?.area;
      const next: Place = {
        spot: lit,
        open: open === undefined ? null : boxOf(open),
        bubble: bubblePlace(
          lit,
          { width: bubble.current.offsetWidth, height: bubble.current.offsetHeight },
          { width: window.innerWidth, height: window.innerHeight },
          step.sides,
          step.over,
          step.beside === undefined ? lit : boxOf(step.beside),
        ),
        parts: (step.parts ?? []).flatMap((part) => boxOf(part) ?? []),
      };
      const key = JSON.stringify(next);
      if (key === last) return;
      last = key;
      setPlace(next);
      setSettled(true);
    };
    frame = requestAnimationFrame(look);
    return () => cancelAnimationFrame(frame);
  }, [shown, step]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps presses, keys and the focus to the tour while it is over the app
  useEffect(() => {
    // Hidden until it is placed, and what is hidden takes no focus.
    if (!shown || !settled) return;
    const usable = step.press ?? step.tries?.part;
    const inTour = (target: EventTarget | null) =>
      target instanceof Node && layer.current?.contains(target) === true;
    const inUse = (target: EventTarget | null) =>
      usable !== undefined &&
      target instanceof Element &&
      target.closest(usable) !== null &&
      // A row's own menu is not what the step asks for.
      target.closest("[data-subagent-action]") === null;
    const stop = (event: Event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    const onPointer = (event: Event) => {
      if (!inTour(event.target) && !inUse(event.target)) stop(event);
    };
    const reachable = () => {
      const used = usable === undefined ? null : findShown(usable);
      return [
        ...(used === null
          ? []
          : [
              ...used.querySelectorAll<HTMLElement>(FOCUSABLE),
              ...(used.matches(FOCUSABLE) ? [used] : []),
            ]
        ).filter(inUse),
        ...(bubble.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []),
      ];
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        stop(event);
        return escape();
      }
      if (event.key === "Tab") {
        stop(event);
        const all = reachable();
        const at = all.indexOf(document.activeElement as HTMLElement);
        all.at(event.shiftKey ? (at < 1 ? -1 : at - 1) : (at + 1) % all.length)?.focus();
        return;
      }
      // The app's shortcuts wait; what a button or a field does with a key does not.
      if (inTour(event.target) || (inUse(event.target) && (event.metaKey || event.ctrlKey))) {
        event.stopImmediatePropagation();
      } else if (!inUse(event.target)) stop(event);
    };
    /** Where the user has to press in the app there is no "Next"; Tab goes there from the bubble. */
    const toNext = () =>
      (bubble.current?.querySelector<HTMLElement>("[data-tour-next]") ?? bubble.current)?.focus({
        preventScroll: true,
      });
    const onFocus = (event: FocusEvent) => {
      if (!inTour(event.target) && !inUse(event.target)) toNext();
    };
    toNext();
    for (const name of POINTER_EVENTS) window.addEventListener(name, onPointer, true);
    window.addEventListener("contextmenu", stop, true);
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("focusin", onFocus);
    return () => {
      for (const name of POINTER_EVENTS) window.removeEventListener(name, onPointer, true);
      window.removeEventListener("contextmenu", stop, true);
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("focusin", onFocus);
    };
  }, [shown, settled, step]);

  const spot = place?.spot ?? null;
  return createPortal(
    <div
      ref={layer}
      data-fwai-feature-guide=""
      data-fwai-tour={step.id}
      data-tour-layer=""
      data-settled={settled || undefined}
      className="pointer-events-none fixed inset-0 z-[140]"
      style={{ visibility: shown && place !== null ? "visible" : "hidden" }}
    >
      <div
        aria-hidden
        className="pointer-events-auto absolute inset-0"
        style={place?.open == null ? undefined : { clipPath: holeIn(place.open) }}
      />
      <div
        aria-hidden
        data-tour-spot=""
        data-press={step.press === undefined ? undefined : ""}
        className="absolute rounded-2xl"
        style={
          spot === null
            ? { left: "50%", top: "50%", width: 0, height: 0 }
            : { left: spot.x, top: spot.y, width: spot.width, height: spot.height }
        }
      />
      {place?.parts.map((part, index) => (
        <div
          // oxlint-disable-next-line react/no-array-index-key -- a step's parts never change places
          key={`${step.id}:${index}`}
          aria-hidden
          data-tour-part=""
          className="absolute rounded-lg"
          style={{
            left: part.x,
            top: part.y,
            width: part.width,
            height: part.height,
            animationDelay: `${0.4 + index * 0.9}s`,
          }}
        />
      ))}
      <div
        ref={bubble}
        role="dialog"
        tabIndex={-1}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={step.text === undefined ? undefined : textId}
        data-tour-bubble=""
        className={cn(
          "pointer-events-auto absolute top-0 left-0 max-w-[calc(100vw-1.5rem)] rounded-2xl border bg-popover p-4 text-popover-foreground shadow-xl outline-none [-webkit-app-region:no-drag]",
          picture === undefined ? "w-72" : "w-84",
        )}
        style={{
          transform: `translate(${Math.round(place?.bubble.x ?? 0)}px, ${Math.round(place?.bubble.y ?? 0)}px)`,
        }}
      >
        {picture}
        <div aria-live="polite">
          <h2 id={titleId} className="text-sm font-semibold wrap-anywhere">
            {m(step.title)}
          </h2>
          {step.text === undefined ? null : (
            <p id={textId} className="mt-1 text-sm text-muted-foreground">
              {m(step.text)}
            </p>
          )}
        </div>
        {props.footer}
      </div>
    </div>,
    document.body,
  );
}
