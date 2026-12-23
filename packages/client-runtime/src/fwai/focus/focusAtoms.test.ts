import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { parseThreadKey, threadKey } from "../../state/entities.ts";
import { createFocusAtoms } from "./focusAtoms.ts";
import { createFocusBatchResponder } from "./focusBatch.ts";
import { isRoutineFocusApproval } from "./focusApprovals.ts";
import { FOCUS_DETAIL_LIMIT } from "./focusDecisions.ts";
import {
  FOCUS_FIXTURE_FLAKY_COMMAND,
  FOCUS_FIXTURE_OFFLINE,
  makeFocusFixture,
} from "./fixtures/fwaiFocusFixture.ts";

const NOW = Date.parse("2026-12-22T12:00:00.000Z");

function setup() {
  const fixture = makeFocusFixture({ nowMs: NOW });
  const subscribed = new Set<string>();
  // Counts the detail subscriptions Focus holds, as the real `pendingRequestsAtom` would open.
  const counted = Atom.family((key: string) =>
    Atom.make((get) => {
      subscribed.add(key);
      get.addFinalizer(() => subscribed.delete(key));
      return get(fixture.inputs.pendingRequestsAtom(parseThreadKey(key)));
    }).pipe(Atom.setIdleTTL(0)),
  );
  const focus = createFocusAtoms({
    ...fixture.inputs,
    pendingRequestsAtom: (ref) => counted(threadKey(ref)),
  });
  // Tests flush the registry's scheduled work so released nodes are removed when asserted.
  const scheduled: Array<() => void> = [];
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      scheduled.push(task);
      return () => {};
    },
  });
  const flush = () => {
    for (const task of scheduled.splice(0)) task();
  };
  const unmount = registry.mount(focus.snapshotAtom);
  return {
    fixture,
    focus,
    registry,
    subscribed,
    flush,
    [Symbol.dispose]: () => {
      unmount();
      registry.dispose();
    },
  };
}

describe("Focus detail subscriptions", () => {
  it("holds at most 12 while in front and none once it leaves", () => {
    using t = setup();
    expect(t.registry.get(t.focus.snapshotAtom).decisions.length).toBeGreaterThan(0);
    expect(t.subscribed.size).toBe(0);

    t.registry.set(t.focus.foregroundAtom, true);
    const snapshot = t.registry.get(t.focus.snapshotAtom);
    expect(t.subscribed.size).toBe(FOCUS_DETAIL_LIMIT);
    expect(snapshot.collapsedCount).toBe(4);

    t.registry.set(t.focus.foregroundAtom, false);
    t.registry.get(t.focus.snapshotAtom);
    t.flush();
    expect(t.subscribed.size).toBe(0);
  });
});

describe("Focus snapshot", () => {
  it("stays the same value when shells arrive again unchanged", () => {
    const fixture = makeFocusFixture({ nowMs: NOW });
    const seed = AtomRegistry.make();
    const shellsAtom = Atom.make(seed.get(fixture.inputs.threadShellsAtom));
    seed.dispose();
    const focus = createFocusAtoms({ ...fixture.inputs, threadShellsAtom: shellsAtom });
    const registry = AtomRegistry.make();
    const unmount = registry.mount(focus.snapshotAtom);
    registry.set(focus.foregroundAtom, true);
    const before = registry.get(focus.snapshotAtom);
    // `ShellStream` resends running shells as new objects with nothing Focus reads changed.
    registry.set(
      shellsAtom,
      registry.get(shellsAtom).map((shell) => ({ ...shell })),
    );
    expect(registry.get(focus.snapshotAtom)).toBe(before);
    unmount();
    registry.dispose();
  });
});

describe("Focus fixture", () => {
  it("covers every card on two computers and counts the third as unknown", () => {
    using t = setup();
    t.registry.set(t.focus.foregroundAtom, true);
    const snapshot = t.registry.get(t.focus.snapshotAtom);
    expect(snapshot.offline).toEqual([
      { environmentId: FOCUS_FIXTURE_OFFLINE, name: "Build box", taskCount: 8 },
    ]);
    expect(snapshot.completed).toHaveLength(12);
    expect(snapshot.running.reduce((sum, project) => sum + project.count, 0)).toBe(60);
    expect(new Set(snapshot.attention.map((item) => item.reason))).toEqual(
      new Set([
        "approval",
        "question",
        "asyncQuestion",
        "plan",
        "signIn",
        "failed",
        "stuck",
        "rateLimited",
      ]),
    );
    const child = snapshot.attention.find((item) => item.titlePath.length === 2);
    expect(child?.titlePath).toEqual(["Move relay to Node", "Update relay migrations"]);
    const group = snapshot.decisions.find(
      (decision) => decision.kind === "approvalGroup" && decision.group.entries.length > 1,
    );
    expect(
      group?.kind === "approvalGroup" && group.group.entries.map((entry) => entry.approval.detail),
    ).toEqual([
      "vp test run apps/server/src/relay.test.ts",
      "vp test run apps/web/src/threadList.test.ts",
      "vp test run apps/mobile/src/composer.test.ts",
      FOCUS_FIXTURE_FLAKY_COMMAND,
    ]);
  });

  it("answers a group from memory, keeps a failed answer for retry and refills the details", async () => {
    using t = setup();
    t.registry.set(t.focus.foregroundAtom, true);
    const before = t.registry.get(t.focus.snapshotAtom);
    const group = before.decisions.find(
      (decision) => decision.kind === "approvalGroup" && decision.group.entries.length > 1,
    );
    if (group?.kind !== "approvalGroup") throw new Error("the fixture has an approval group");
    const responder = createFocusBatchResponder({
      respond: (target, decision) =>
        t.fixture.respondToApproval(t.registry, {
          environmentId: target.ref.environmentId,
          input: { threadId: target.ref.threadId, requestId: target.requestId, decision },
        }),
      current: (target) => {
        const detail = t.registry.get(t.fixture.inputs.pendingRequestsAtom(target.ref));
        const approval = detail?.approvals.find((entry) => entry.requestId === target.requestId);
        return approval === undefined
          ? null
          : { approval, access: { canRespond: true, sharedEnvironment: false } };
      },
    });
    const targets = group.group.entries.map((entry) => ({
      ref: entry.ref,
      requestId: entry.approval.requestId,
    }));
    expect(
      group.group.entries.every((entry) => isRoutineFocusApproval(entry.approval, entry.access)),
    ).toBe(true);
    const first = await responder.run(targets, "accept");
    expect(first.map((result) => result.outcome)).toEqual([
      "answered",
      "answered",
      "answered",
      "failed",
    ]);
    const retry = await responder.run(targets, "accept");
    expect(retry.map((result) => result.outcome)).toEqual(["gone", "gone", "gone", "answered"]);

    const after = t.registry.get(t.focus.snapshotAtom);
    t.flush();
    expect(after.collapsedCount).toBe(0);
    expect(t.subscribed.size).toBe(FOCUS_DETAIL_LIMIT);
    // The answered group leaves, and the two file reads that were summaries now share a group.
    expect(after.badgeCount).toBe(before.badgeCount - 2);
    const answered = new Set(targets.map((target) => threadKey(target.ref)));
    expect(after.attention.some((item) => answered.has(threadKey(item.asker)))).toBe(false);
  });
});
