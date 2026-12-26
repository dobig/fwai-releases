import { createFocusAtoms } from "@t3tools/client-runtime/fwai/focus/focusAtoms";
import { focusProjectTargets } from "@t3tools/client-runtime/fwai/focus/focusTarget";
import { makeFocusFixture } from "@t3tools/client-runtime/fwai/focus/fixtures/fwaiFocusFixture";
import type { ThreadStructureRuntime } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  focusCanManage,
  focusCanMessage,
  focusDirectChoice,
  focusDispatchMode,
  focusGroupDetails,
  focusGroupLabel,
  focusGroupPreview,
  focusIncludedEntries,
  focusProjectChips,
  focusRequestKey,
  scopeFocusDecisions,
} from "./focusRows";

function fixtureSnapshot() {
  const fixture = makeFocusFixture({ nowMs: Date.parse("2026-12-22T12:00:00Z") });
  const registry = AtomRegistry.make();
  const focus = createFocusAtoms(fixture.inputs);
  registry.set(focus.foregroundAtom, true);
  return {
    snapshot: registry.get(focus.snapshotAtom),
    projects: registry.get(fixture.inputs.projectsAtom),
    environments: registry.get(fixture.inputs.environmentsAtom),
  };
}

describe("Focus rows", () => {
  const { snapshot, projects, environments } = fixtureSnapshot();
  const groups = snapshot.decisions.flatMap((decision) =>
    decision.kind === "approvalGroup" ? [decision] : [],
  );
  const tests = groups.toSorted((a, b) => b.group.entries.length - a.group.entries.length)[0]!;

  it("labels a command group by what its commands share and lists each in full", () => {
    expect(focusGroupLabel(tests.group)).toEqual({ kind: "command", text: "vp test run" });
    expect(focusGroupDetails(tests.group)).toContain("vp test run apps/server/src/relay.test.ts");
  });

  it("drops an answered request from its group at once, and the group once it is empty", () => {
    const [first, ...rest] = tests.group.entries;
    const one = new Set([focusRequestKey(first!.ref, first!.approval.requestId)]);
    const after = scopeFocusDecisions(snapshot.decisions, null, one).find(
      (decision) => decision.key === tests.key,
    );
    expect(after?.kind === "approvalGroup" && after.group.entries).toEqual(rest);
    const all = new Set(
      tests.group.entries.map((entry) => focusRequestKey(entry.ref, entry.approval.requestId)),
    );
    expect(
      scopeFocusDecisions(snapshot.decisions, null, all).some((d) => d.key === tests.key),
    ).toBe(false);
  });

  it("filters to one project and lists only projects with something pending", () => {
    const gateway = {
      environmentId: EnvironmentId.make("focus-fixture-studio"),
      projectId: ProjectId.make("studio-gateway"),
    };
    const scoped = scopeFocusDecisions(snapshot.decisions, gateway, new Set());
    expect(scoped.length).toBeGreaterThan(0);
    expect(scoped.length).toBeLessThan(snapshot.decisions.length);
    const chips = focusProjectChips(
      snapshot.attention,
      focusProjectTargets(projects, environments),
    );
    expect(chips.map((chip) => chip.projectId)).not.toContain("offline-fwai");
    expect(chips.find((chip) => chip.projectId === "studio-gateway")?.count).toBeGreaterThan(0);
  });

  it("answers in place only a single choice of a few without free text", () => {
    const questions = snapshot.decisions.flatMap((decision) =>
      decision.kind === "question" ? [decision] : [],
    );
    const direct = questions.filter((decision) => focusDirectChoice(decision.userInput) !== null);
    expect(direct.map((decision) => decision.attention.task.title)).toEqual([
      "Pick the onboarding copy",
    ]);
  });

  it("leaves the commands unticked in a group out of Approve all", () => {
    const all = focusIncludedEntries(
      groups.map((decision) => decision.group),
      new Set(),
    );
    const [unticked] = tests.group.entries;
    const key = focusRequestKey(unticked!.ref, unticked!.approval.requestId);
    const included = focusIncludedEntries(
      groups.map((decision) => decision.group),
      new Set([key]),
    );
    expect(included).toHaveLength(all.length - 1);
    expect(included).not.toContain(unticked);
  });

  it("shows an exact command group's whole command on the folded card", () => {
    const exact = groups.find((decision) => decision.group.key.startsWith("command:exact:"))!;
    const label = focusGroupLabel(exact.group);
    expect(label).toEqual({ kind: "command", text: "git status && rm -rf dist" });
    expect(focusGroupPreview(exact.group, "git status && rm -rf dist")).toEqual({
      details: [],
      wrapTitle: true,
    });
    const preview = focusGroupPreview(tests.group, "vp test run");
    expect(preview.wrapTitle).toBe(false);
    expect(preview.details.length).toBeGreaterThan(1);
  });
});

describe("Focus access", () => {
  const owner = {
    canOperate: true,
    capabilities: null,
    canDecideLocal: true,
    sharedEnvironment: false,
  };
  const collaborator = {
    canOperate: true,
    capabilities: { sendMessages: true, answerApprovals: true, answerQuestions: true },
    canDecideLocal: false,
    sharedEnvironment: true,
  };
  const viewer = {
    ...collaborator,
    capabilities: { sendMessages: false, answerApprovals: false, answerQuestions: false },
  };

  it("lets a collaborator message but not settle or start tasks, and a viewer neither", () => {
    expect([focusCanMessage(owner), focusCanManage(owner)]).toEqual([true, true]);
    expect([focusCanMessage(collaborator), focusCanManage(collaborator)]).toEqual([true, false]);
    expect([focusCanMessage(viewer), focusCanManage(viewer)]).toEqual([false, false]);
    expect(focusCanMessage({ ...owner, canOperate: false })).toBe(false);
  });
});

describe("Focus dispatch mode", () => {
  const runtime = (
    status: "idle" | "preparing" | "starting" | "running" | "waiting",
  ): ThreadStructureRuntime => ({
    status,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: null,
    lastError: null,
  });

  it("follows the thread composer: plain when idle, queued while setting up, else the user's choice", () => {
    expect(focusDispatchMode(null, "steer")).toBeNull();
    expect(focusDispatchMode(runtime("idle"), "steer")).toBeNull();
    expect(focusDispatchMode(runtime("preparing"), "steer")).toBe("queue");
    expect(focusDispatchMode(runtime("starting"), "steer")).toBe("queue");
    expect(focusDispatchMode(runtime("running"), "steer")).toBe("steer");
    expect(focusDispatchMode(runtime("waiting"), "queue")).toBe("queue");
  });
});
