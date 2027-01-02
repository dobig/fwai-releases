import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { agentFigureColors } from "./agentFigureColors.ts";
import { createAgentFigureModel } from "./agentFigureModel.ts";
import { createAgentFigurePoser } from "./agentFigurePose.ts";
import { createAgentFigureSignal } from "./agentFigureSignal.ts";
import { agentIsWorking } from "./agentFigureState.ts";
import { AGENT_UNREAD_RED } from "./agentUnreadMark.ts";

const laptop = EnvironmentId.make("laptop");
const studio = EnvironmentId.make("studio");
const window = {
  environmentId: laptop,
  threadId: ThreadId.make("personal-agent-00000001-0000-4000-8000-000000000000"),
};
type Shell = Parameters<typeof agentIsWorking>[0][number];

const shell = (id: string, overrides: Partial<Shell> = {}): Shell => ({
  environmentId: laptop,
  id: ThreadId.make(id),
  lineage: { parentThreadId: null } as Shell["lineage"],
  delegatedFrom: null,
  hasActionableProposedPlan: false,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  interactionMode: "default",
  latestRun: null,
  runtime: { status: "running", activeRunId: null } as Shell["runtime"],
  ...overrides,
});

describe("whether the agent is at work", () => {
  it.each([
    ["its own reply", shell(window.threadId), true],
    [
      "a task it handed off",
      shell("task", { lineage: { parentThreadId: window.threadId } as Shell["lineage"] }),
      true,
    ],
    [
      "a task it started on another computer",
      shell("task", { environmentId: studio, delegatedFrom: window as Shell["delegatedFrom"] }),
      true,
    ],
    ["a colleague's work", shell("personal-agent-work-areq_1"), true],
    ["the user's own thread", shell("thread-1"), false],
    [
      "an agent the user had before",
      shell("personal-agent-00000002-0000-4000-8000-000000000000"),
      false,
    ],
    ["a task waiting for the user", shell(window.threadId, { hasPendingApprovals: true }), false],
  ])("with %s running", (_label, running, expected) => {
    expect(agentIsWorking([running], window)).toBe(expected);
  });
});

describe("the figure's colours", () => {
  it("keeps a black or white theme free of the faint hue its grey carries", () => {
    for (const grey of [
      [0.094, 0.094, 0.106],
      [0.98, 0.98, 0.98],
    ] as const) {
      expect(agentFigureColors(grey).cloth[1]).toBe(0);
    }
  });

  it("keeps clothes darker than the body in the palest theme", () => {
    for (const primary of [
      [0.98, 0.98, 0.98],
      [0.85, 0.93, 1],
    ] as const) {
      const { body, cloth } = agentFigureColors(primary);
      expect(body[2] - cloth[2]).toBeGreaterThan(0.2);
    }
  });
});

describe("the figure's two signs", () => {
  /** The figure once it has settled into a state: sat at its laptop, its antenna's ball lit. */
  const figure = () => {
    vi.stubGlobal("document", { createElement: () => ({ getContext: () => null }) });
    const model = createAgentFigureModel();
    const poser = createAgentFigurePoser(model);
    const signal = createAgentFigureSignal(model.antenna, model.antennaBall, model.lamp);
    vi.unstubAllGlobals();
    model.setColor([0.11, 0.31, 0.85]);
    return (working: boolean, lit: boolean, still = false) => {
      poser.approach(working ? "working" : "awake", 1);
      if (lit && !still) signal.arrive();
      signal.approach(lit, 1, 0.4, true);
      poser.draw({
        time: 0.5,
        shrink: 0,
        lookX: 0,
        lookY: 0,
        swing: 0,
        seated: 0,
        still,
        jump: signal.jump(),
        grins: signal.grins(),
      });
      signal.draw(1);
      return {
        sits: model.laptop.visible && model.character.position.y < -0.3,
        lit: `#${model.antennaBall.material.color.getHexString()}` === AGENT_UNREAD_RED,
      };
    };
  };

  it.each([false, true])(
    "are apart: it sits for work, the ball lights for news (still: %s)",
    (still) => {
      const settle = figure();
      for (const [working, lit] of [
        [false, false],
        [false, true],
        [true, false],
        [true, true],
        // Seen, with work left.
        [true, false],
      ] as const) {
        expect(settle(working, lit, still)).toEqual({ sits: working, lit });
      }
    },
  );
});
