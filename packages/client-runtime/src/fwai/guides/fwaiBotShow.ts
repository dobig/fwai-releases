// fwai: what the figure does on each page of its guide, once, then it stands still. Every client
// plays the same steps with its own parts; places are pixels within the guide's stage.
import type { FeatureGuideEnd } from "@t3tools/contracts/fwai/relayApi";

import type { AgentFigure, AgentFigureState } from "../agentFigure/agentFigureScene.ts";

/** The figure's canvas before scaling, and the icon it shrinks into at the canvas's bottom. */
export const GUIDE_FIGURE = { width: 281, height: 300, icon: 64 } as const;
export const GUIDE_FIGURE_ICON = {
  size: GUIDE_FIGURE.icon * 0.83,
  centerFromBottom: GUIDE_FIGURE.icon * 0.45,
} as const;
/** The entry of the menu the show presses: `FWAI_BOT_GUIDE_SCENE.menu`'s "Shrink to the header". */
const SHRINK_ENTRY = 1;

export interface GuidePoint {
  readonly x: number;
  readonly y: number;
}
/** The canvas's top left corner and its scale. */
export interface GuideSpot extends GuidePoint {
  readonly scale: number;
}
export interface GuideStageSize {
  readonly width: number;
  readonly height: number;
}
export type GuideEase = "arrive" | "carry";
/** Bezier control points of each way to move. */
export const GUIDE_EASE = {
  arrive: [0.3, 0.9, 0.3, 1],
  carry: [0.45, 0.05, 0.3, 1],
} as const satisfies Record<GuideEase, readonly [number, number, number, number]>;

/** What a client moves and shows for the steps. */
export interface GuideParts {
  readonly figure: () => Pick<AgentFigure, "greet" | "look" | "setState" | "swing"> | null;
  readonly moveFigure: (to: GuideSpot, ms: number, ease: GuideEase) => void;
  /** How far the shadow on the floor is from the middle. */
  readonly moveFloor: (x: number) => void;
  readonly show: (part: "ask" | "reply" | "menu" | "pointer", on: boolean) => void;
  readonly highlight: (entry: number | null) => void;
  /** The middle of a menu entry, near its start. */
  readonly entryAt: (entry: number) => GuidePoint;
  readonly movePointer: (to: GuidePoint, ms: number) => void;
  /** `menu` is what opens the menu: a right click, or a touch held down. */
  readonly press: (how: "tap" | "menu" | null) => void;
}

const AWAKE: AgentFigureState = {
  mood: "awake",
  shrunk: false,
  held: false,
  seated: false,
  lit: false,
  arriving: 0,
};

/** A narrow stage has the figure smaller, and beside its menu on the second page. */
const isNarrow = ({ width }: GuideStageSize) => width < 460;

export function guideFigureSpot(
  stage: GuideStageSize,
  page: number,
  moved: Partial<GuidePoint> = {},
): GuideSpot {
  const narrow = isNarrow(stage);
  const scale = Math.min(narrow ? 0.68 : 0.92, (stage.height - 24) / GUIDE_FIGURE.height);
  const across = (narrow ? (page === 0 ? 14 : -62) : 0) + (moved.x ?? 0);
  return {
    scale,
    x: stage.width / 2 - (GUIDE_FIGURE.width * scale) / 2 + across,
    y: stage.height - GUIDE_FIGURE.height * scale - 14 + (moved.y ?? 0),
  };
}

/** Shrunk into its icon at the stage's top right, where a header would have it. */
function cornerSpot(stage: GuideStageSize): GuideSpot {
  const scale = 0.62;
  return {
    scale,
    x: stage.width - 34 - (GUIDE_FIGURE.width * scale) / 2,
    y: 50 - GUIDE_FIGURE.height * scale,
  };
}

/** Why a step's wait ended early. */
const STOPPED = Symbol("stopped");

export function createGuideShow(options: {
  readonly end: FeatureGuideEnd;
  readonly parts: GuideParts;
  readonly stage: () => GuideStageSize;
  /** Nothing moves: each page shows how it ends. */
  readonly still: boolean;
}) {
  const { end, parts, stage, still } = options;
  let run = 0;
  let state = AWAKE;
  let current = 0;
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const set = (change: Partial<AgentFigureState>) => {
    state = { ...state, ...change };
    parts.figure()?.setState(state);
  };
  const look = (x: number, y: number) => parts.figure()?.look(x, y);
  const greet = () => parts.figure()?.greet();
  const move = (to: GuideSpot, ms: number, ease: GuideEase = "arrive") =>
    parts.moveFigure(to, still ? 0 : ms, ease);

  const stop = () => {
    run += 1;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  };
  type Wait = (ms: number) => Promise<void>;
  const play = (steps: (wait: Wait) => Promise<void>) => {
    stop();
    const mine = run;
    const wait: Wait = (ms) =>
      new Promise((resolve, reject) => {
        // oxlint-disable-next-line effecttsgo/global-timers -- steps of a drawing, played by React clients without an Effect runtime
        const timer = setTimeout(() => {
          timers.delete(timer);
          if (mine === run) resolve();
          else reject(STOPPED);
        }, ms);
        timers.add(timer);
      });
    void steps(wait).catch((error: unknown) => {
      if (error !== STOPPED) throw error;
    });
  };

  const calm = (page: number) => {
    for (const part of ["ask", "reply", "menu", "pointer"] as const) parts.show(part, false);
    parts.highlight(null);
    parts.press(null);
    parts.moveFloor(isNarrow(stage()) ? (page === 0 ? 14 : -62) : 0);
    set(AWAKE);
    look(0, 0);
    current = page;
  };

  const ending = () => {
    if (current === 0) {
      parts.show("ask", true);
      parts.show("reply", true);
    } else parts.show("menu", true);
  };

  const talks = async (wait: Wait) => {
    greet();
    await wait(2500);
    look(0.9, -0.3);
    parts.show("ask", true);
    await wait(1500);
    look(0, 0);
    set({ mood: "working" });
    await wait(3200);
    set({ mood: "awake" });
    look(-0.6, -0.2);
    parts.show("reply", true);
    await wait(600);
    greet();
    await wait(1800);
    look(0, 0);
  };

  const makesWay = async (wait: Wait) => {
    const size = stage();
    const narrow = isNarrow(size);
    const middle = { x: size.width / 2 + (narrow ? -62 : 0), y: size.height * 0.6 };
    const tap = async () => {
      parts.press("tap");
      await wait(200);
      parts.press(null);
    };
    const openMenu = async () => {
      parts.movePointer({ x: middle.x + 26, y: middle.y }, 750);
      look(0.3, 0.2);
      await wait(850);
      parts.press("menu");
      await wait(end === "phone" ? 750 : 260);
      parts.press(null);
      parts.show("menu", true);
      await wait(700);
    };
    await wait(500);
    parts.movePointer({ x: size.width - 20, y: size.height - 10 }, 0);
    await wait(40);
    parts.show("pointer", true);

    // The menu's second entry sends it to the corner; pressing the icon there brings it back.
    await openMenu();
    parts.movePointer(parts.entryAt(SHRINK_ENTRY), 450);
    look(0.8, 0.1);
    await wait(480);
    parts.highlight(SHRINK_ENTRY);
    await wait(450);
    await tap();
    parts.highlight(null);
    parts.show("menu", false);
    set({ shrunk: true });
    await wait(620);
    const corner = cornerSpot(size);
    move(corner, 650);
    await wait(1500);
    parts.movePointer(
      {
        x: corner.x + (GUIDE_FIGURE.width * corner.scale) / 2,
        y: corner.y + GUIDE_FIGURE.height * corner.scale - 16,
      },
      550,
    );
    await wait(650);
    await tap();
    move(guideFigureSpot(size, 1), 600);
    await wait(380);
    set({ shrunk: false });
    await wait(900);

    // Picked up, carried to both sides and put back.
    const grip = { x: middle.x + 10, y: middle.y - 10 };
    parts.movePointer(grip, 500);
    await wait(560);
    set({ held: true });
    parts.press("tap");
    await wait(260);
    let from = 0;
    for (const [x, y, ms] of [
      [narrow ? -18 : -140, -26, 620],
      [narrow ? 112 : 90, -34, 800],
      [0, 0, 560],
    ] as const) {
      move(guideFigureSpot(size, 1, { x, y }), ms, "carry");
      parts.movePointer({ x: grip.x + x, y: grip.y + y }, ms);
      for (let step = 0; step < 8; step += 1) {
        parts.figure()?.swing(x < from ? -4 : 4);
        await wait(ms / 8);
      }
      from = x;
    }
    set({ held: false });
    parts.press(null);
    greet();
    await wait(2300);
    await openMenu();
    parts.show("pointer", false);
    look(0.5, 0);
  };

  return {
    /** Shows a page from its start; `ms` is how long the figure takes to its place there. */
    page: (page: number, ms = 450) => {
      stop();
      calm(page);
      move(guideFigureSpot(stage(), page), ms);
      if (still) return ending();
      play(async (wait) => {
        // From wherever it stood over the app, it arrives before it begins.
        if (ms > 450) await wait(ms - 50);
        await (page === 0 ? talks(wait) : makesWay(wait));
      });
    },
    /** After the stage changed size: the figure at its place, the show over. */
    settle: () => {
      stop();
      calm(current);
      move(guideFigureSpot(stage(), current), 0);
      ending();
    },
    /** Sends the figure away, back to where it stands over the app. */
    leave: (to: GuideSpot, how: Partial<AgentFigureState>, ms: number) => {
      stop();
      calm(current);
      set(how);
      move(to, ms);
    },
    stop,
  };
}
export type GuideShow = ReturnType<typeof createGuideShow>;
