// fwai: Focus's state on the phone (dobig/fwai_code#682), from the shared logic layer in
// client-runtime. Live, it reads every connected computer through the atoms the thread list uses;
// Metro started with EXPO_PUBLIC_T3CODE_FWAI_FOCUS_FIXTURE=1 swaps in the dev fixture instead, and
// every answer, settle and send then goes through the fixture's own actions.
import { useAtomValue } from "@effect/atom-react";
import { waitsForAgentWork } from "@t3tools/client-runtime/fwai/agent-work-requests";
import {
  threadCapabilities,
  findSharedThread,
} from "@t3tools/client-runtime/sharing/shared-threads";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { deadlineStore } from "@t3tools/client-runtime/clock";
import {
  createFocusAtoms,
  type FocusAtomInputs,
  type FocusSnapshot,
} from "@t3tools/client-runtime/fwai/focus/focusAtoms";
import type { FocusEnvironment } from "@t3tools/client-runtime/fwai/focus/focusClassify";
import type { FocusThreadAccess } from "@t3tools/client-runtime/fwai/focus/focusApprovals";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { PendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ProjectId,
  type ProviderApprovalDecision,
  type RuntimeRequestId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { connectedEnvironmentIdsAtom, environmentIdentitiesAtom } from "../../state/presentation";
import { environmentProjects } from "../../state/projects";
import { environmentSession, sessionHasScope } from "../../state/session";
import { sharedEnvironmentAtom, sharedThreads } from "../../state/sharing";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import { fwaiLocalExec } from "../localExec/localExecState";
import { focusTabEnabled } from "./focusAvailability";
import { focusCanManage, focusCanMessage } from "./focusRows";

type Result = AtomCommandResult<unknown, unknown>;

/** What the fixture does in memory in place of a computer. */
export interface FocusFixtureActions {
  readonly respondToApproval: (
    ref: ScopedThreadRef,
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<Result>;
  readonly respondToUserInput: (
    ref: ScopedThreadRef,
    requestId: RuntimeRequestId,
    answers: Readonly<Record<string, unknown>>,
  ) => Promise<Result>;
  readonly setSettled: (ref: ScopedThreadRef, settled: boolean) => Result;
  readonly send: (
    input:
      | { readonly kind: "task"; readonly ref: ScopedThreadRef; readonly text: string }
      | {
          readonly kind: "newTask";
          readonly environmentId: EnvironmentId;
          readonly projectId: ProjectId;
          readonly text: string;
        },
  ) => AtomCommandResult<ScopedThreadRef, unknown>;
}

export interface FocusPermissions {
  /** Task keys this session may send a message to. */
  readonly messageable: ReadonlySet<string>;
  /** Finished task keys this session may settle. */
  readonly settleable: ReadonlySet<string>;
}

export interface FocusModel {
  readonly atoms: ReturnType<typeof createFocusAtoms>;
  /** The snapshot, read again when a task turns stuck or a snoozed one wakes. */
  readonly snapshotAtom: Atom.Atom<FocusSnapshot>;
  readonly badgeCountAtom: Atom.Atom<number>;
  readonly permissionsAtom: Atom.Atom<FocusPermissions>;
  readonly shellsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly projectsAtom: Atom.Atom<ReadonlyArray<EnvironmentProject>>;
  readonly environmentsAtom: Atom.Atom<ReadonlyArray<FocusEnvironment>>;
  readonly pendingRequestsAtom: (ref: ScopedThreadRef) => Atom.Atom<PendingThreadRequests | null>;
  readonly accessAtom: (ref: ScopedThreadRef) => Atom.Atom<FocusThreadAccess>;
  /** Someone else's environment shared to this account: no new tasks there. */
  readonly sharedEnvironmentAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  /** Null when live. */
  readonly fixture: FocusFixtureActions | null;
}

const environmentsAtom = Atom.make((get): ReadonlyArray<FocusEnvironment> => {
  const connected = new Set(get(connectedEnvironmentIdsAtom));
  return get(environmentIdentitiesAtom).map(({ environmentId, label }) => ({
    environmentId,
    name: label,
    connected: connected.has(environmentId),
  }));
}).pipe(Atom.withLabel("focus:environments"));

/** What `ChildThreadApprovals` and `FwaiLocalExecApprovals` read, as one atom per thread. */
const accessFamily = Atom.family((key: string) =>
  Atom.make((get): FocusThreadAccess => {
    const { environmentId, threadId } = parseThreadKey(key);
    const canOperate = sessionHasScope(
      get(environmentSession.sessionStateAtom(environmentId)),
      AuthOrchestrationOperateScope,
    );
    const sharedEnvironment = get(sharedEnvironmentAtom(environmentId));
    const shared = sharedEnvironment
      ? findSharedThread(get(sharedThreads.stateValueAtom).threads, environmentId, threadId)
      : null;
    return {
      canOperate,
      capabilities: sharedEnvironment
        ? threadCapabilities({
            sharedEnvironment,
            role: shared?.role ?? null,
            requireApproval: shared?.requireApproval,
            agentWork: waitsForAgentWork(
              get(environmentThreadShells.threadShellAtom({ environmentId, threadId })),
            ),
          })
        : null,
      canDecideLocal: get(fwaiLocalExec.decide.permissionAtom(environmentId)),
      sharedEnvironment,
    };
  }),
);

/** Focus's reads on top of the logic layer's atoms, as both the live and the fixture model use. */
function completeModel(
  inputs: FocusAtomInputs,
  rest: Pick<FocusModel, "shellsAtom" | "sharedEnvironmentAtom" | "fixture">,
): FocusModel {
  const atoms = createFocusAtoms(inputs);
  // One deadline for the next change no shell announces, held while the tab or its badge reads.
  const dueAtom = Atom.make((get) => {
    const due = get(atoms.classificationAtom).nextDueAt;
    if (due === null) return null;
    const registry = get.registry;
    get.addFinalizer(
      deadlineStore(due).subscribe(() => registry.update(atoms.tickAtom, (tick) => tick + 1)),
    );
    return due;
  }).pipe(Atom.withLabel("focus:due"));
  const snapshotAtom = Atom.make((get) => {
    get(dueAtom);
    return get(atoms.snapshotAtom);
  }).pipe(Atom.withLabel("focus:live-snapshot"));
  const permissionsAtom = Atom.make((get): FocusPermissions => {
    const snapshot = get(snapshotAtom);
    const messageable = new Set<string>();
    const settleable = new Set<string>();
    for (const task of snapshot.tasks) {
      if (focusCanMessage(get(inputs.accessAtom(task.ref)))) messageable.add(task.key);
    }
    for (const { task } of snapshot.completed) {
      if (focusCanManage(get(inputs.accessAtom(task.ref)))) settleable.add(task.key);
    }
    return { messageable, settleable };
  }).pipe(Atom.withLabel("focus:permissions"));
  return {
    atoms,
    snapshotAtom,
    badgeCountAtom: Atom.make((get) => {
      get(dueAtom);
      return get(atoms.badgeCountAtom);
    }).pipe(Atom.withLabel("focus:live-badge-count")),
    permissionsAtom,
    projectsAtom: inputs.projectsAtom,
    environmentsAtom: inputs.environmentsAtom,
    pendingRequestsAtom: inputs.pendingRequestsAtom,
    accessAtom: inputs.accessAtom,
    ...rest,
  };
}

function createLiveModel(): FocusModel {
  return completeModel(
    {
      threadShellsAtom: environmentThreadShells.threadShellsAtom,
      projectsAtom: environmentProjects.projectsAtom,
      environmentsAtom,
      childThreadInputsAtom: environmentThreadShells.childThreadInputsAtom,
      pendingRequestsAtom: environmentThreadDetails.pendingRequestsAtom,
      accessAtom: (ref) => accessFamily(threadKey(ref)),
    },
    {
      shellsAtom: environmentThreadShells.threadShellsAtom,
      sharedEnvironmentAtom,
      fixture: null,
    },
  );
}

const fixtureModelAtom = Atom.make<FocusModel | null>(null).pipe(Atom.keepAlive);
const NOT_SHARED = Atom.make(false);

if (__DEV__ && process.env.EXPO_PUBLIC_T3CODE_FWAI_FOCUS_FIXTURE === "1") {
  void import("@t3tools/client-runtime/fwai/focus/fixtures/fwaiFocusFixture").then(
    ({ makeFocusFixture }) => {
      const fixture = makeFocusFixture({ nowMs: Date.now() });
      const response = (ref: ScopedThreadRef, requestId: RuntimeRequestId) => ({
        environmentId: ref.environmentId,
        input: { threadId: ref.threadId as ThreadId, requestId },
      });
      appAtomRegistry.set(
        fixtureModelAtom,
        completeModel(fixture.inputs, {
          shellsAtom: fixture.inputs.threadShellsAtom,
          sharedEnvironmentAtom: () => NOT_SHARED,
          fixture: {
            respondToApproval: (ref, requestId, decision) => {
              const base = response(ref, requestId);
              return fixture.respondToApproval(appAtomRegistry, {
                ...base,
                input: { ...base.input, decision },
              });
            },
            respondToUserInput: (ref, requestId, answers) => {
              const base = response(ref, requestId);
              return fixture.respondToUserInput(appAtomRegistry, {
                ...base,
                input: { ...base.input, answers },
              });
            },
            setSettled: (ref, settled) =>
              fixture.setSettled(
                appAtomRegistry,
                { environmentId: ref.environmentId, threadId: ref.threadId as ThreadId },
                settled,
              ),
            send: (input) =>
              fixture.send(
                appAtomRegistry,
                input.kind === "task"
                  ? {
                      ...input,
                      ref: {
                        environmentId: input.ref.environmentId,
                        threadId: input.ref.threadId as ThreadId,
                      },
                    }
                  : input,
              ),
          },
        }),
      );
    },
  );
}

const FOCUS_FIXTURE = __DEV__ && process.env.EXPO_PUBLIC_T3CODE_FWAI_FOCUS_FIXTURE === "1";
// Atoms only: nothing subscribes until a screen or the badge reads them.
const liveModel = FOCUS_FIXTURE ? null : createLiveModel();

/** Focus's state, or null while the fixture loads. */
export function useFocusModel(): FocusModel | null {
  const fixture = useAtomValue(fixtureModelAtom);
  return FOCUS_FIXTURE ? fixture : liveModel;
}

const NO_BADGE_ATOM = Atom.make(0);

/** The tab's badge: what needs the user, only while the tab is in the bar. */
export function useFwaiFocusBadge(): string | undefined {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const enabled = focusTabEnabled(
    AsyncResult.isSuccess(preferences) ? preferences.value : undefined,
  );
  const model = useFocusModel();
  const count = useAtomValue(enabled && model ? model.badgeCountAtom : NO_BADGE_ATOM);
  return count > 0 ? (count > 99 ? "99+" : String(count)) : undefined;
}
