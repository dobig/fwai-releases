// fwai: the figure in its own guide. It comes from where it stands over the app, plays each page
// once and goes back. It is drawn over the dialog, not in it, to cross the app on its way.
import type { AgentFigure } from "@t3tools/client-runtime/fwai/agent-figure-scene";
import { FWAI_BOT_GUIDE_SCENE } from "@t3tools/client-runtime/fwai/guides/fwaiBotGuide";
import {
  createGuideShow,
  GUIDE_EASE,
  GUIDE_FIGURE,
  GUIDE_FIGURE_ICON,
  guideFigureSpot,
  type GuidePoint,
  type GuideShow,
  type GuideSpot,
} from "@t3tools/client-runtime/fwai/guides/fwaiBotShow";
import { type Msg, useMessages } from "gt-react";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { AgentFigureCanvas } from "../agentFigure/AgentFigureCanvas";
import { AgentGlyph } from "../agentFigure/AgentGlyph";
import {
  type AgentFigureSeen,
  findAgentFigure,
  findAgentHeaderIcon,
  findFloatingAgentFigure,
  setAgentFigureGuided,
} from "../agentFigure/agentFigureGuided";
import { prefersReducedMotion } from "../agentFigure/agentFigurePlace";
import { cn } from "../../lib/utils";
import type { FeatureGuideStageProps } from "./featureGuideContent";

/** A message or request waits until the guide is over. */
const NO_SIGN = { lit: false, arriving: 0 } as const;
const ARRIVE_MS = 850;
const RETURN_MS = 800;
const FADE_MS = 220;

/** The dialog's own place, without the zoom it opens with. */
function placeOf(element: HTMLElement): GuidePoint {
  let x = 0;
  let y = 0;
  for (let at: Element | null = element; at instanceof HTMLElement; at = at.offsetParent) {
    x += at.offsetLeft;
    y += at.offsetTop;
  }
  return { x, y };
}

const bezier = (ease: keyof typeof GUIDE_EASE) => `cubic-bezier(${GUIDE_EASE[ease].join(",")})`;

/** The figure's canvas laid over what the user sees of it in the app. */
function spotOver({ whole, box }: AgentFigureSeen): GuideSpot {
  if (whole) return { x: box.x, y: box.y, scale: box.height / GUIDE_FIGURE.height };
  const scale = box.width / GUIDE_FIGURE.icon;
  return {
    scale,
    x: box.x + box.width / 2 - (GUIDE_FIGURE.width * scale) / 2,
    y: box.bottom - GUIDE_FIGURE.height * scale,
  };
}

export function FwaiBotStage(
  props: FeatureGuideStageProps & {
    /** What is said beside the figure on the first page. */
    readonly scene?: { readonly ask: string | Msg; readonly reply: string | Msg };
  },
) {
  const { onGone, onReady, page, phase, stage, started } = props;
  const m = useMessages();
  const said = props.scene ?? FWAI_BOT_GUIDE_SCENE;
  /** No WebGL, or less motion wanted: the flat icon, and each page as it ends. */
  const [still, setStill] = useState(prefersReducedMotion);
  const [startShrink] = useState<0 | 1>(() => (findFloatingAgentFigure()?.whole === false ? 1 : 0));
  const figureRef = useRef<AgentFigure | null>(null);
  const layer = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const icon = useRef<HTMLSpanElement>(null);
  const scene = useRef<HTMLDivElement>(null);
  const floor = useRef<HTMLDivElement>(null);
  const stillIcon = useRef<HTMLSpanElement>(null);
  const show = useRef<GuideShow | null>(null);

  const [onShrink] = useState(() => (shrink: number) => {
    const flat = Math.max(0, Math.min(1, (shrink - 0.62) / 0.33));
    if (icon.current) icon.current.style.opacity = String(flat);
    if (canvas.current) canvas.current.style.opacity = String(1 - flat);
  });
  const ready = useEffectEvent(onReady);
  const gone = useEffectEvent(onGone);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- without a scene to wait for, the guide can show at once
  useEffect(() => {
    if (still) ready();
  }, [still]);

  const place = (to: GuideSpot, ms: number, ease: keyof typeof GUIDE_EASE) => {
    if (body.current === null) return;
    body.current.style.transition = ms === 0 ? "none" : `transform ${ms}ms ${bezier(ease)}`;
    body.current.style.transform = `translate(${to.x}px, ${to.y}px) scale(${to.scale})`;
  };
  const begin = useEffectEvent((element: HTMLElement, still: boolean) => {
    const part = (name: string) =>
      scene.current?.querySelector<HTMLElement>(`[data-part="${name}"]`) ?? null;
    let origin = placeOf(element);
    const lay = () => {
      origin = placeOf(element);
      if (scene.current === null) return;
      Object.assign(scene.current.style, {
        left: `${origin.x}px`,
        top: `${origin.y}px`,
        width: `${element.offsetWidth}px`,
        height: `${element.offsetHeight}px`,
      });
    };
    lay();
    const playing = createGuideShow({
      end: "computer",
      still,
      stage: () => ({ width: element.offsetWidth, height: element.offsetHeight }),
      parts: {
        figure: () => figureRef.current,
        moveFigure: (to, ms, ease) =>
          place({ ...to, x: to.x + origin.x, y: to.y + origin.y }, ms, ease),
        moveFloor: (x) => {
          for (const moved of [floor.current, stillIcon.current])
            moved?.style.setProperty("translate", `${x}px 0`);
        },
        show: (name, on) => part(name)?.toggleAttribute("data-on", on),
        highlight: (entry) =>
          part("menu")
            ?.querySelectorAll("li")
            .forEach((item, index) => item.toggleAttribute("data-hot", index === entry)),
        entryAt: (entry) => {
          const menu = part("menu");
          const item = menu?.querySelectorAll("li")[entry];
          return {
            x: (menu?.offsetLeft ?? 0) + (item?.offsetLeft ?? 0) + 58,
            y: (menu?.offsetTop ?? 0) + (item?.offsetTop ?? 0) + (item?.offsetHeight ?? 0) / 2,
          };
        },
        movePointer: (to, ms) => {
          const pointer = part("pointer");
          if (pointer === null) return;
          pointer.style.transition = `transform ${ms}ms cubic-bezier(.45,.05,.25,1), opacity .2s`;
          pointer.style.transform = `translate(${to.x}px, ${to.y}px)`;
        },
        press: (how) => part("pointer")?.toggleAttribute("data-press", how !== null),
      },
    });
    // Another page's words may be longer, which moves the dialog.
    show.current = {
      ...playing,
      page: (next) => {
        lay();
        playing.page(next);
      },
      settle: () => {
        lay();
        playing.settle();
      },
    };
    // From the header it would cross the page as a speck: there it is simply in the dialog.
    const from = still ? null : findFloatingAgentFigure();
    setAgentFigureGuided("away");
    if (layer.current) {
      layer.current.style.visibility = "visible";
      if (from === null) {
        layer.current.animate([{ opacity: 0 }, { opacity: 1 }], { duration: FADE_MS });
      }
    }
    place(
      from === null
        ? (() => {
            const spot = guideFigureSpot(
              { width: element.offsetWidth, height: element.offsetHeight },
              0,
            );
            return { ...spot, x: spot.x + origin.x, y: spot.y + origin.y };
          })()
        : spotOver(from),
      0,
      "arrive",
    );
    // The place it starts from has to be laid out, or it would not travel from there.
    void body.current?.offsetWidth;
    playing.page(page, from === null ? 0 : ARRIVE_MS);

    const measure = () =>
      [placeOf(element).x, placeOf(element).y, element.offsetWidth, element.offsetHeight].join();
    let last = measure();
    const onResize = () => {
      const next = measure();
      if (next === last) return;
      last = next;
      lay();
      playing.settle();
    };
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      playing.stop();
    };
  });
  const open = phase === "open" && stage !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- plays the show on the laid-out dialog, frame by frame outside React
  useLayoutEffect(() => {
    if (open) return begin(stage, still);
  }, [open, stage, still]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the figure over the app comes back once this one is gone
  useEffect(() => () => setAgentFigureGuided(null), []);

  const turn = useEffectEvent((to: number) => show.current?.page(to));
  const turned = useRef(page);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- plays the page the user turned to
  useEffect(() => {
    if (turned.current === page) return;
    turned.current = page;
    turn(page);
  }, [page]);

  const settle = useEffectEvent(() => {
    if (phase === "open") show.current?.settle();
  });
  const { error } = props;
  const lastError = useRef(error);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the dialog the error's line has just moved, and brings the figure along
  useLayoutEffect(() => {
    if (lastError.current === error) return;
    lastError.current = error;
    settle();
  }, [error]);

  const fade = () =>
    layer.current?.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: FADE_MS,
      fill: "forwards",
    });
  const leaveTo = (home: AgentFigureSeen) => {
    const origin = { x: scene.current?.offsetLeft ?? 0, y: scene.current?.offsetTop ?? 0 };
    const spot = spotOver(home);
    show.current?.leave(
      { ...spot, x: spot.x - origin.x, y: spot.y - origin.y },
      { shrunk: !home.whole },
      RETURN_MS,
    );
  };
  const leave = useEffectEvent((then: (run: () => void, ms: number) => void) => {
    const end = () => {
      fade();
      then(gone, FADE_MS);
    };
    const giveUp = () => {
      show.current?.stop();
      end();
    };
    if (still) return giveUp();
    // Kept away until the conversation is open, it is not looked for where it stood before.
    if (!started) setAgentFigureGuided("returning");
    const seek = (left: number) => {
      const home = started ? findAgentHeaderIcon() : findAgentFigure();
      if (home === null) return left === 0 ? giveUp() : then(() => seek(left - 1), 50);
      leaveTo(home);
      then(gone, RETURN_MS + 50);
    };
    seek(started ? 12 : 0);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- plays the way out, then tells the guide it is over
  useEffect(() => {
    if (phase !== "leaving") return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    leave((run, ms) => (timer = setTimeout(run, ms)));
    return () => clearTimeout(timer);
  }, [phase]);

  return (
    <>
      {stage === null ? null : createPortal(<div ref={floor} data-fwai-bot-floor="" />, stage)}
      {createPortal(
        <div
          ref={layer}
          aria-hidden
          data-fwai-guide-figure=""
          className="pointer-events-none fixed inset-0 z-[55] select-none"
          style={{ visibility: "hidden" }}
        >
          {still ? null : (
            <div
              ref={body}
              className="absolute top-0 left-0 origin-top-left"
              style={{ width: GUIDE_FIGURE.width, height: GUIDE_FIGURE.height }}
            >
              <div ref={canvas} className="absolute inset-0">
                <AgentFigureCanvas
                  directed
                  mood="awake"
                  shrunk={startShrink === 1}
                  held={false}
                  sign={NO_SIGN}
                  height={GUIDE_FIGURE.height}
                  icon={GUIDE_FIGURE_ICON}
                  figureRef={figureRef}
                  startShrink={startShrink}
                  onReady={onReady}
                  onShrink={onShrink}
                  onUnavailable={() => setStill(true)}
                />
              </div>
              <span
                ref={icon}
                className="absolute bottom-0 left-1/2 size-16 -translate-x-1/2 text-primary opacity-0"
              >
                <AgentGlyph mood="awake" filled className="size-full" />
              </span>
            </div>
          )}
          <div
            ref={scene}
            data-fwai-bot-scene=""
            className={cn("absolute", phase === "leaving" && "opacity-0")}
          >
            {still ? (
              <span ref={stillIcon} className="absolute inset-x-0 bottom-7 grid place-items-center">
                <AgentGlyph mood="awake" filled className="size-32 text-primary" />
              </span>
            ) : null}
            <div data-part="ask" data-say="" className="bg-primary text-primary-foreground">
              {m(said.ask)}
            </div>
            <div data-part="reply" data-say="" className="bg-popover text-popover-foreground">
              {m(said.reply)}
            </div>
            <ul data-part="menu" className="border bg-popover text-popover-foreground shadow-lg">
              {FWAI_BOT_GUIDE_SCENE.menu.map((entry) => (
                <li key={m(entry)}>{m(entry)}</li>
              ))}
            </ul>
            <div data-part="pointer" className="text-primary">
              <svg viewBox="0 0 24 24" className="size-6">
                <path d="M3 2l6.5 18 2.6-7.4L19.5 10z" strokeWidth={1.6} strokeLinejoin="round" />
              </svg>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
