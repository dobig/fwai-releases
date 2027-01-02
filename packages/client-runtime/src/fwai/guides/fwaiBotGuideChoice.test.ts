import type { FeatureGuideEnd, FeatureGuideSeen } from "@t3tools/contracts/fwai/relayApi";
import { EnvironmentId } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { createFeatureGuideController, type FeatureGuideStore } from "./featureGuideController.ts";
import { type FeatureGuideMarks, NO_FEATURE_GUIDE_MARKS } from "./featureGuideMarks.ts";
import { FEATURE_GUIDES } from "./featureGuides.ts";
import { type AgentJobs, createAgentJobsAtom } from "./fwaiBotGuideChoice.ts";

const OWN = "fwai-bot";
const JOBS = "fwai-bot-jobs";
const BOTH = "fwai-bot-with-jobs";
const ENDS = ["computer", "phone"] as const;

/** The account's marks on the relay, which every device reaches. */
function makeRelay(...ids: ReadonlyArray<string>) {
  return makeRelayOf("computer", ids);
}
function makeRelayOf(end: FeatureGuideEnd, ids: ReadonlyArray<string>) {
  const seen: Array<FeatureGuideSeen> = ids.map((guideId) => ({ guideId, end }));
  const relay = {
    mode: "up" as "up" | "down" | "old",
    /** The relay takes no more than these. */
    takes: (_id: string) => true,
    ids: () => seen.map(({ guideId }) => guideId),
    list: async () =>
      relay.mode === "down"
        ? ("unreachable" as const)
        : relay.mode === "old"
          ? ("unsupported" as const)
          : [...seen],
    mark: async (_account: string, mark: FeatureGuideSeen) => {
      if (relay.mode !== "up" || !relay.takes(mark.guideId)) return false;
      seen.push(mark);
      return true;
    },
  };
  return relay;
}

function makeDisk() {
  const disk = {
    marks: NO_FEATURE_GUIDE_MARKS as FeatureGuideMarks,
    read: async () => disk.marks,
    update: async (change: Parameters<FeatureGuideStore["update"]>[0]) => {
      const next = change(disk.marks);
      if (next !== null) disk.marks = next;
      return next !== null;
    },
  };
  return disk;
}

const settle = async () => {
  for (let turn = 0; turn < 80; turn += 1) await Promise.resolve();
};

/** One run of the app; `look` answers which guide is on screen under these conditions. */
function open(
  relay: ReturnType<typeof makeRelay>,
  end: FeatureGuideEnd = "computer",
  disk = makeDisk(),
) {
  const guides = createFeatureGuideController({
    guides: FEATURE_GUIDES,
    end,
    store: disk,
    relay,
    prepare: async () => {},
  });
  const look = async (
    agentJobs: AgentJobs,
    agent: "on" | "off" | "invitable" = "on",
    atAgentWindow = true,
  ): Promise<string | null> => {
    guides.setConditions({
      account: { id: "alice" },
      context: {
        agentOn: agent === "on",
        agentInvitable: agent === "invitable",
        agentJobs,
        atAgentWindow,
      },
      clear: true,
    });
    return shown();
  };
  const shown = async () => {
    await settle();
    await guides.onScreen();
    const showing = guides.getSnapshot();
    return showing?.shown === true ? showing.guide.id : null;
  };
  /** Closes what is on screen; answers what comes up right after it. */
  const close = async () => {
    guides.close();
    return shown();
  };
  return { look, close, guides, introduced: () => guides.getSnapshot()?.introduced };
}

describe("which guide an account gets", () => {
  it.each(
    ENDS.flatMap((end) => [
      // seen before, the feature, what shows, what is remembered then
      { end, seen: [], jobs: "off" as const, shows: OWN, after: [OWN] },
      { end, seen: [], jobs: "on" as const, shows: BOTH, after: [OWN, JOBS] },
      { end, seen: [OWN], jobs: "off" as const, shows: null, after: [OWN] },
      { end, seen: [OWN], jobs: "on" as const, shows: JOBS, after: [OWN, JOBS] },
      { end, seen: [OWN, JOBS], jobs: "on" as const, shows: null, after: [OWN, JOBS] },
    ]),
  )("$end, seen $seen, jobs $jobs: $shows, once", async ({ end, seen, jobs, shows, after }) => {
    const relay = makeRelayOf(end, seen);
    const app = open(relay, end);
    expect(await app.look(jobs)).toBe(shows);
    expect(await app.close()).toBeNull();
    expect(relay.ids()).toEqual(after);
    // Nothing more on this kind of device, in this run or another.
    expect(await app.look(jobs, "off")).toBeNull();
    expect(await app.look(jobs)).toBeNull();
    expect(await open(relay, end).look(jobs)).toBeNull();
  });

  it.each(ENDS)("after a %s, the other kind of device tours its own window once", async (end) => {
    const other = end === "computer" ? "phone" : "computer";
    const relay = makeRelay();
    expect(await open(relay, end).look("on")).toBe(BOTH);
    // Who fwai Bot is was said already.
    expect(await open(relay, other).look("off")).toBeNull();
    expect(await open(relay, other).look("on")).toBe(JOBS);
    for (const again of ENDS) expect(await open(relay, again).look("on")).toBeNull();
  });

  it.each(ENDS)("its own guide on an older client's %s counts as having met it", async (end) => {
    const relay = makeRelayOf(end, [OWN]);
    for (const device of ENDS) expect(await open(relay, device).look("on")).toBe(JOBS);
  });

  it.each(["down", "old"] as const)(
    "both in one is remembered here when closed halfway, the relay %s",
    async (mode) => {
      const relay = makeRelay();
      const disk = makeDisk();
      expect(await open(relay, "computer", disk).look("on")).toBe(BOTH);
      relay.mode = mode;
      expect(await open(relay, "computer", disk).look("on")).toBeNull();
      expect(await open(relay, "computer", disk).look("off")).toBeNull();
    },
  );
});

describe("the tour", () => {
  it.each([[], [OWN]])("waits for fwai Bot's window, seen before: %s", async (...seen) => {
    const relay = makeRelay(...seen);
    const app = open(relay);
    expect(await app.look("on", "on", false)).toBeNull();
    expect(relay.ids()).toEqual(seen);
    expect(await app.look("on")).toBe(seen.length === 0 ? BOTH : JOBS);
  });
});

describe("never two in a row", () => {
  it("waits until the Bot's computer said whether it keeps jobs", async () => {
    const relay = makeRelay();
    const app = open(relay);
    expect(await app.look("unknown")).toBeNull();
    expect(relay.ids()).toEqual([]);
    expect(await app.look("on")).toBe(BOTH);
    expect(await app.close()).toBeNull();
  });

  it("the jobs open while the Bot's own guide is up: theirs comes the next time", async () => {
    const relay = makeRelay();
    const disk = makeDisk();
    const app = open(relay, "computer", disk);
    expect(await app.look("off")).toBe(OWN);
    expect(await app.look("on")).toBe(OWN);
    expect(await app.close()).toBeNull();
    expect(await app.look("on", "off")).toBeNull();
    expect(await app.look("on")).toBeNull();
    expect(await open(relay, "computer", disk).look("on")).toBe(JOBS);
  });

  it("after the invite comes one guide", async () => {
    const app = open(makeRelay());
    expect(await app.look("off", "invitable")).toBe("fwai-bot-invite");
    // Turned on from it; its computer answers a moment later.
    await app.look("unknown");
    expect(await app.close()).toBeNull();
    expect(await app.look("on")).toBe(BOTH);
    expect(await app.close()).toBeNull();
  });
});

describe("turned on from the invite, which said who fwai Bot is", () => {
  const INVITE = "fwai-bot-invite";
  it.each(
    ENDS.flatMap((end) => [
      { end, jobs: "on" as const, shows: BOTH, after: [INVITE, OWN, JOBS] },
      { end, jobs: "off" as const, shows: OWN, after: [INVITE, OWN] },
    ]),
  )("$end, jobs $jobs: $shows follows without that", async ({ end, jobs, shows, after }) => {
    const relay = makeRelay();
    const app = open(relay, end);
    expect(await app.look("unknown", "invitable")).toBe(INVITE);
    app.guides.pressed(INVITE, true);
    await app.look("unknown");
    await app.close();
    expect(await app.look(jobs)).toBe(shows);
    expect(app.introduced()).toBe(true);
    expect(relay.ids()).toEqual(after);
  });

  it.each(["not pressed", "did not turn on", "opened again", "another account"])(
    "%s: it starts from the beginning",
    async (how) => {
      const relay = makeRelay();
      const disk = makeDisk();
      let app = open(relay, "computer", disk);
      expect(await app.look("unknown", "invitable")).toBe(INVITE);
      if (how !== "not pressed") app.guides.pressed(INVITE, true);
      if (how === "did not turn on") app.guides.pressed(INVITE, false);
      await app.close();
      if (how === "opened again") app = open(relay, "computer", disk);
      if (how === "another account") {
        app.guides.setConditions({
          account: { id: "bob" },
          context: { agentOn: false, agentInvitable: false, agentJobs: "unknown" },
          clear: true,
        });
      }
      expect(await app.look("on")).toBe(BOTH);
      expect(app.introduced()).toBe(false);
    },
  );
});

describe("the account's other devices", () => {
  it("shows nothing while the relay cannot say whether the Bot was met", async () => {
    const relay = makeRelay(OWN);
    relay.mode = "down";
    const app = open(relay);
    expect(await app.look("on")).toBeNull();
    relay.mode = "up";
    await app.look("on", "off");
    expect(await app.look("on")).toBe(JOBS);
  });

  it("only the jobs' mark reached the relay: the Bot counts as met", async () => {
    const relay = makeRelay();
    relay.takes = (id) => id === JOBS;
    expect(await open(relay).look("on")).toBe(BOTH);
    expect(await open(relay, "phone").look("off")).toBeNull();
    expect(await open(relay, "phone").look("on")).toBe(JOBS);
  });
});

describe("whether the Bot keeps jobs", () => {
  const home = EnvironmentId.make("home");
  it.each([
    { open: false, said: false, has: false, jobs: "off" },
    { open: false, said: true, has: true, jobs: "off" },
    { open: true, said: false, has: true, jobs: "unknown" },
    { open: true, said: true, has: false, jobs: "off" },
    { open: true, said: true, has: true, jobs: "on" },
  ])("this build $open, its computer said $said, has them $has: $jobs", (input) => {
    using registry = Object.assign(AtomRegistry.make(), {
      [Symbol.dispose]() {
        registry.dispose();
      },
    });
    const atom = createAgentJobsAtom({
      agentAtom: Atom.make({ environmentId: home }),
      open: input.open,
      saidAtom: () => Atom.make(input.said),
      availableAtom: () => Atom.make(input.has),
    });
    expect(registry.get(atom)).toBe(input.jobs);
  });
});
