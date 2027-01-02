import type { FeatureGuideEnd, FeatureGuideSeen } from "@t3tools/contracts/fwai/relayApi";
import { describe, expect, it } from "vite-plus/test";

import {
  createFeatureGuideController,
  type FeatureGuideConditions,
  type FeatureGuideStore,
} from "./featureGuideController.ts";
import { type FeatureGuideMarks, NO_FEATURE_GUIDE_MARKS } from "./featureGuideMarks.ts";
import type { FeatureGuide, FeatureGuideAudience } from "./featureGuides.ts";

const guideFor = (audience: FeatureGuideAudience, id = "new-thing"): FeatureGuide => ({
  id,
  audience,
  mayShow: ({ agentOn }) => agentOn,
});

/** The relay as every device of every account reaches it. */
function makeRelay() {
  const accounts = new Map<string, Array<FeatureGuideSeen>>();
  const relay = {
    mode: "up" as "up" | "down" | "old" | "empty",
    asked: 0,
    seenBy: (account: string) => accounts.get(account) ?? [],
    list: async (account: string) => {
      relay.asked += 1;
      if (relay.mode === "down") return "unreachable" as const;
      if (relay.mode === "old") return "unsupported" as const;
      return relay.mode === "empty" ? [] : relay.seenBy(account);
    },
    mark: async (account: string, seen: FeatureGuideSeen) => {
      if (relay.mode === "down" || relay.mode === "old") return false;
      accounts.set(account, [...relay.seenBy(account), seen]);
      return true;
    },
  };
  return relay;
}

/** What survives a restart, shared by a device's windows; each step is atomic, as on disk. */
function makeDisk() {
  const disk = {
    marks: NO_FEATURE_GUIDE_MARKS as FeatureGuideMarks,
    broken: false,
    read: async () => {
      if (disk.broken) throw new Error("unreadable");
      return disk.marks;
    },
    update: async (change: Parameters<FeatureGuideStore["update"]>[0]) => {
      if (disk.broken) throw new Error("full");
      const next = change(disk.marks);
      if (next !== null) disk.marks = next;
      return next !== null;
    },
  };
  return disk;
}

const READY: FeatureGuideConditions = {
  account: { id: "alice" },
  context: { agentOn: true, agentInvitable: false, agentJobs: "off" },
  clear: true,
};
const settle = async () => {
  for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
};

/** One run of the app on a device; the disk and the relay outlive it. */
function open(input: {
  readonly relay: ReturnType<typeof makeRelay>;
  readonly disk?: ReturnType<typeof makeDisk>;
  readonly end?: FeatureGuideEnd;
  readonly guides?: ReadonlyArray<FeatureGuide>;
  readonly prepare?: (guide: FeatureGuide) => Promise<void>;
  readonly confirm?: (guide: FeatureGuide) => Promise<boolean>;
  readonly cover?: Parameters<typeof createFeatureGuideController>[0]["cover"];
}) {
  const controller = createFeatureGuideController({
    guides: input.guides ?? [guideFor("either")],
    end: input.end ?? "computer",
    store: input.disk ?? makeDisk(),
    relay: input.relay,
    prepare: input.prepare ?? (async () => {}),
    ...(input.confirm === undefined ? {} : { confirm: input.confirm }),
    ...(input.cover === undefined ? {} : { cover: input.cover }),
  });
  /** The id on screen, once the client laid out what it was given. */
  const look = async (conditions: Partial<FeatureGuideConditions> = {}) => {
    controller.setConditions({ ...READY, ...conditions });
    await settle();
    await controller.onScreen();
    const showing = controller.getSnapshot();
    return showing?.shown === true ? showing.guide.id : null;
  };
  return { controller, look };
}

describe("who must see a guide", () => {
  it.each([
    // audience, first on, then shown on [computer, phone]
    ["either", "computer", [false, false]],
    ["either", "phone", [false, false]],
    ["each", "computer", [false, true]],
    ["each", "phone", [true, false]],
    ["computer", "computer", [false, false]],
    ["phone", "phone", [false, false]],
  ] as const)("%s: seen on a %s, other devices then show it: %j", async (audience, end, then) => {
    const relay = makeRelay();
    const guides = [guideFor(audience)];
    expect(await open({ relay, end, guides }).look()).toBe("new-thing");
    // Other devices of the account: nothing about the guide is on their disks.
    expect([
      (await open({ relay, end: "computer", guides }).look()) !== null,
      (await open({ relay, end: "phone", guides }).look()) !== null,
    ]).toEqual(then);
  });

  it.each([
    ["computer", "phone"],
    ["phone", "computer"],
  ] as const)("%s: never on a %s, seen or not", async (audience, other) => {
    const relay = makeRelay();
    const guides = [guideFor(audience)];
    expect(await open({ relay, end: other, guides }).look()).toBeNull();
    expect(relay.asked).toBe(0);
    expect(await open({ relay, end: audience, guides }).look()).toBe("new-thing");
  });
});

describe("a guide shows only the first time", () => {
  it.each(["up", "down", "old", "empty"] as const)(
    "not again after the app was killed on its first page, with the relay %s",
    async (mode) => {
      const relay = makeRelay();
      const disk = makeDisk();
      expect(await open({ relay, disk }).look()).toBe("new-thing");
      relay.mode = mode;
      expect(await open({ relay, disk }).look()).toBeNull();
    },
  );

  it("not again after the agent was turned off and on, or the account signed out and in", async () => {
    const app = open({ relay: makeRelay() });
    expect(await app.look()).toBe("new-thing");
    app.controller.close();
    await app.look({ context: { agentOn: false, agentInvitable: false, agentJobs: "off" } });
    expect(await app.look()).toBeNull();
    await app.look({
      account: { id: null },
      context: { agentOn: false, agentInvitable: false, agentJobs: "off" },
    });
    expect(await app.look()).toBeNull();
  });

  it("stores the mark before it shows, and stays until the user is done with it", async () => {
    const disk = makeDisk();
    const { controller, look } = open({ relay: makeRelay(), disk });
    const markedWhenShown: Array<boolean> = [];
    controller.subscribe(() => {
      if (controller.getSnapshot()?.shown)
        markedWhenShown.push(disk.marks.accounts.alice?.seen.includes("new-thing") === true);
    });
    expect(await look()).toBe("new-thing");
    expect(markedWhenShown).toEqual([true]);
    // Another dialog, the agent going off, a new check: none of it takes the guide away.
    expect(
      await look({
        clear: false,
        context: { agentOn: false, agentInvitable: false, agentJobs: "off" },
      }),
    ).toBe("new-thing");
    await controller.check();
    expect(controller.getSnapshot()?.shown).toBe(true);
    controller.close();
    expect(controller.getSnapshot()).toBeNull();
  });

  it("shows in one of two windows", async () => {
    const relay = makeRelay();
    const disk = makeDisk();
    const windows = [open({ relay, disk }), open({ relay, disk })];
    const shown = await Promise.all(windows.map((window) => window.look()));
    expect(shown.filter((id) => id !== null)).toEqual(["new-thing"]);
  });
});

describe("a guide that could not be shown is not marked", () => {
  it("while something is in the way, the app is behind, or who is signed in is not known", async () => {
    const disk = makeDisk();
    const relay = makeRelay();
    const { controller, look } = open({ relay, disk });
    expect(await look({ clear: false })).toBeNull();
    expect(await look({ account: "loading" })).toBeNull();
    // Laid out, but a dialog opened before it was on screen.
    controller.setConditions(READY);
    await settle();
    expect(controller.getSnapshot()?.shown).toBe(false);
    expect(await look({ clear: false })).toBeNull();
    expect(disk.marks).toEqual(NO_FEATURE_GUIDE_MARKS);
    expect(await look()).toBe("new-thing");
  });

  it("while a dialog is open; once it closes the relay is asked again", async () => {
    const disk = makeDisk();
    const relay = makeRelay();
    let dialogOpen = true;
    let close = () => {};
    const cover = {
      present: () => dialogOpen,
      gone: () => new Promise<void>((resolve) => (close = resolve)),
    };
    const { look } = open({ relay, disk, cover });
    expect(await look()).toBeNull();
    expect(disk.marks).toEqual(NO_FEATURE_GUIDE_MARKS);
    // Meanwhile the phone showed it.
    await open({ relay, end: "phone" }).look();
    dialogOpen = false;
    close();
    expect(await look()).toBeNull();
    expect(disk.marks).toEqual(NO_FEATURE_GUIDE_MARKS);
  });

  it("when its content does not load", async () => {
    const disk = makeDisk();
    let loads = false;
    const prepare = () => (loads ? Promise.resolve() : Promise.reject(new Error("offline")));
    const { look } = open({ relay: makeRelay(), disk, prepare });
    expect(await look()).toBeNull();
    expect(disk.marks).toEqual(NO_FEATURE_GUIDE_MARKS);
    loads = true;
    await look({ clear: false });
    expect(await look()).toBe("new-thing");
  });

  it("nor shown when its mark cannot be stored", async () => {
    const disk = makeDisk();
    const { controller } = open({ relay: makeRelay(), disk });
    controller.setConditions(READY);
    await settle();
    disk.broken = true;
    await controller.onScreen();
    expect(controller.getSnapshot()).toBeNull();
  });
});

describe("the relay", () => {
  it("unreachable: shows nothing this time, and the guide once it answers", async () => {
    const relay = makeRelay();
    relay.mode = "down";
    const { controller, look } = open({ relay });
    expect(await look()).toBeNull();
    relay.mode = "up";
    await controller.check();
    expect(await look()).toBe("new-thing");
  });

  it("without the endpoint: this device alone remembers", async () => {
    const relay = makeRelay();
    relay.mode = "old";
    const disk = makeDisk();
    expect(await open({ relay, disk }).look()).toBe("new-thing");
    expect(await open({ relay, disk }).look()).toBeNull();
    // Once the relay is newer it gets the mark this device kept.
    relay.mode = "up";
    await open({ relay, disk }).look();
    expect(relay.seenBy("alice")).toEqual([{ guideId: "new-thing", end: "computer" }]);
  });

  it("one guide's failed last check leaves the next guide its turn", async () => {
    const guides = [guideFor("either", "first"), guideFor("either", "second")];
    const confirm = async ({ id }: FeatureGuide) => {
      if (id === "first") throw new Error("no answer");
      return true;
    };
    expect(await open({ relay: makeRelay(), guides, confirm }).look()).toBe("second");
  });

  it("does not put a guide together again once the relay said it was seen", async () => {
    const relay = makeRelay();
    await open({ relay, end: "phone" }).look();
    let prepared = 0;
    const { controller, look } = open({ relay, prepare: async () => void (prepared += 1) });
    await look();
    await controller.check();
    await settle();
    expect(prepared).toBe(1);
  });

  it("gets a mark made offline later, once", async () => {
    const relay = makeRelay();
    const disk = makeDisk();
    const first = open({ relay, disk });
    first.controller.setConditions(READY);
    await settle();
    relay.mode = "down";
    await first.controller.onScreen();
    expect(first.controller.getSnapshot()?.shown).toBe(true);
    expect(relay.seenBy("alice")).toEqual([]);
    relay.mode = "up";
    for (let again = 0; again < 2; again += 1) await open({ relay, disk }).look();
    expect(relay.seenBy("alice")).toEqual([{ guideId: "new-thing", end: "computer" }]);
    expect(disk.marks.accounts.alice?.unsent).toEqual([]);
  });

  it("is asked before a guide is put together, so one seen elsewhere never flashes", async () => {
    const relay = makeRelay();
    await open({ relay, end: "phone" }).look();
    const { controller, look } = open({ relay });
    let changes = 0;
    controller.subscribe(() => (changes += 1));
    expect(await look()).toBeNull();
    expect(changes).toBe(0);
  });
});

describe("accounts on one device", () => {
  it("keep their marks apart, and each other's unsent ones to themselves", async () => {
    const relay = makeRelay();
    const disk = makeDisk();
    const app = open({ relay, disk });
    app.controller.setConditions(READY);
    await settle();
    relay.mode = "down";
    await app.controller.onScreen();
    // Bob signs in with Alice's guide still open.
    relay.mode = "up";
    expect(await app.look({ account: { id: "bob" } })).toBe("new-thing");
    expect(relay.seenBy("bob")).toHaveLength(1);
    expect(relay.seenBy("alice")).toEqual([]);
    app.controller.close();
    expect(await app.look()).toBeNull();
    expect(relay.seenBy("alice")).toHaveLength(1);
  });

  it("count what was seen signed out, for that device only", async () => {
    const relay = makeRelay();
    const disk = makeDisk();
    const app = open({ relay, disk });
    expect(await app.look({ account: { id: null } })).toBe("new-thing");
    expect(relay.asked).toBe(0);
    app.controller.close();
    expect(await app.look()).toBeNull();
    expect(relay.seenBy("alice")).toEqual([]);
    expect(await open({ relay }).look()).toBe("new-thing");
  });
});

it("shows one guide at a time, the next when the app is looked at again", async () => {
  const guides = [guideFor("either", "one"), guideFor("either", "two")];
  const app = open({ relay: makeRelay(), guides });
  expect(await app.look()).toBe("one");
  app.controller.close();
  expect(app.controller.getSnapshot()).toBeNull();
  await app.look({ clear: false });
  expect(await app.look()).toBe("two");
});
