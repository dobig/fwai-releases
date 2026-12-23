// fwai: Focus's atoms for web and desktop, fed by every connected environment's thread shells. A dev
// server started with T3CODE_FWAI_FOCUS_FIXTURE=1 feeds them from the local Focus fixture instead;
// each check is spelled out where it is used so a production build drops the fixture's import.
import { deadlineStore } from "@t3tools/client-runtime/clock";
import type { FocusThreadAccess } from "@t3tools/client-runtime/fwai/focus/focusApprovals";
import { createFocusAtoms } from "@t3tools/client-runtime/fwai/focus/focusAtoms";
import type { FocusEnvironment } from "@t3tools/client-runtime/fwai/focus/focusClassify";
import type { makeFocusFixture } from "@t3tools/client-runtime/fwai/focus/fixtures/fwaiFocusFixture";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../../connection/catalog";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentSummaries } from "../../state/presentation";
import { environmentProjects } from "../../state/projects";
import { environmentSession, sessionHasScope } from "../../state/session";
import {
  isSharedEnvironmentAtom,
  threadCapabilitiesAtom,
  threadCapabilitiesKey,
} from "../../state/sharing";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import { fwaiLocalExec } from "../localExec/localExecState";

export type FocusFixture = ReturnType<typeof makeFocusFixture>;

/** The dev fixture once loaded, else null: Focus reads the live environments. */
export const focusFixtureAtom = Atom.make<FocusFixture | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("focus:fixture"),
);

if (import.meta.env.DEV && import.meta.env.VITE_T3CODE_FWAI_FOCUS_FIXTURE === "1") {
  void import("@t3tools/client-runtime/fwai/focus/fixtures/fwaiFocusFixture").then((fixture) => {
    appAtomRegistry.set(focusFixtureAtom, fixture.makeFocusFixture({ nowMs: Date.now() }));
  });
}

const liveEnvironmentsAtom = Atom.make((get): ReadonlyArray<FocusEnvironment> => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  const connected = new Set(get(environmentSummaries.connectedEnvironmentIdsAtom));
  return get(environmentSummaries.identitiesAtom)
    .filter((identity) => catalog.entries.get(identity.environmentId)?.enabled === true)
    .map((identity) => ({
      environmentId: identity.environmentId,
      name: identity.label,
      connected: connected.has(identity.environmentId),
    }));
}).pipe(Atom.withLabel("focus:live-environments"));

const liveAccessAtom = Atom.family((key: string) => {
  const ref = parseThreadKey(key);
  return Atom.make((get): FocusThreadAccess => ({
    canOperate: sessionHasScope(
      get(environmentSession.sessionStateAtom(ref.environmentId)),
      AuthOrchestrationOperateScope,
    ),
    capabilities: get(threadCapabilitiesAtom(threadCapabilitiesKey(ref))),
    canDecideLocal: get(fwaiLocalExec.decide.permissionAtom(ref.environmentId)),
    sharedEnvironment: get(isSharedEnvironmentAtom(ref.environmentId)),
  })).pipe(Atom.withLabel(`focus:access:${key}`));
});

const childThreadInputsAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const fixture = get(focusFixtureAtom);
    const ref = parseThreadKey(key);
    return get(
      fixture === null
        ? environmentThreadShells.childThreadInputsAtom(ref)
        : fixture.inputs.childThreadInputsAtom(ref),
    );
  }),
);

const pendingRequestsAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const fixture = get(focusFixtureAtom);
    const ref = parseThreadKey(key);
    return get(
      fixture === null
        ? environmentThreadDetails.pendingRequestsAtom(ref)
        : fixture.inputs.pendingRequestsAtom(ref),
    );
  }),
);

const accessAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const fixture = get(focusFixtureAtom);
    const ref = parseThreadKey(key);
    return get(fixture === null ? liveAccessAtom(key) : fixture.inputs.accessAtom(ref));
  }),
);

export const focusProjectsAtom = Atom.make((get) => {
  const fixture = get(focusFixtureAtom);
  return get(fixture === null ? environmentProjects.projectsAtom : fixture.inputs.projectsAtom);
}).pipe(Atom.withLabel("focus:projects"));

export const focusEnvironmentsAtom = Atom.make((get) => {
  const fixture = get(focusFixtureAtom);
  return get(fixture === null ? liveEnvironmentsAtom : fixture.inputs.environmentsAtom);
}).pipe(Atom.withLabel("focus:environments"));

const focusThreadShellsAtom = Atom.make((get) => {
  const fixture = get(focusFixtureAtom);
  return get(
    fixture === null ? environmentThreadShells.threadShellsAtom : fixture.inputs.threadShellsAtom,
  );
}).pipe(Atom.withLabel("focus:thread-shells"));

export const focus = createFocusAtoms({
  threadShellsAtom: focusThreadShellsAtom,
  projectsAtom: focusProjectsAtom,
  environmentsAtom: focusEnvironmentsAtom,
  childThreadInputsAtom: (ref) => childThreadInputsAtom(threadKey(ref)),
  pendingRequestsAtom: (ref) => pendingRequestsAtom(threadKey(ref)),
  accessAtom: (ref) => accessAtom(threadKey(ref)),
});

/**
 * Reads Focus again when `nextDueAt` passes (a task reads as stuck or wakes, and no shell arrives
 * then), for as long as the page or the sidebar badge shows it: one deadline, never a poll.
 */
const dueAtom = Atom.make((get) => {
  const due = get(focus.classificationAtom).nextDueAt;
  if (due === null) return null;
  const registry = get.registry;
  get.addFinalizer(
    deadlineStore(due).subscribe(() => registry.update(focus.tickAtom, (tick) => tick + 1)),
  );
  return due;
}).pipe(Atom.withLabel("focus:due"));

/** The Focus snapshot, kept current as tasks turn stuck or wake. */
export const focusSnapshotAtom = Atom.make((get) => {
  get(dueAtom);
  return get(focus.snapshotAtom);
}).pipe(Atom.withLabel("focus:live-snapshot"));

/** The sidebar badge's count, kept current like the snapshot. */
export const focusBadgeCountAtom = Atom.make((get) => {
  get(dueAtom);
  return get(focus.badgeCountAtom);
}).pipe(Atom.withLabel("focus:live-badge-count"));

/** A thread's request details, as Focus reads them. */
export const focusPendingRequestsAtom = (ref: ScopedThreadRef) =>
  pendingRequestsAtom(threadKey(ref));

/** What this session may do in a thread, as Focus judges it. */
export const focusAccessAtom = (ref: ScopedThreadRef) => accessAtom(threadKey(ref));

/** The finished tasks this session may settle, by task key: settling needs the operate scope. */
export const focusSettleableAtom = Atom.make((get) => {
  const keys = new Set<string>();
  for (const item of get(focusSnapshotAtom).completed) {
    if (get(accessAtom(item.task.key)).canOperate) keys.add(item.task.key);
  }
  return keys;
}).pipe(Atom.withLabel("focus:settleable"));
