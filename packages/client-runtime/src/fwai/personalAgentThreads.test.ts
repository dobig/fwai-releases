import {
  EnvironmentId,
  ThreadId,
  type OrchestrationV2ArchivedShellSnapshot,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadFamily,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { PrimaryConnectionTarget } from "../connection/model.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import {
  createArchivedThreadSnapshotsAtomFamily,
  makeArchivedThreadsEnvironmentKey,
} from "../state/archivedThreads.ts";
import { v2Project, v2ShellSnapshot, v2ThreadShell } from "../state/orchestrationV2TestFixtures.ts";
import type { EnvironmentThreadShell } from "../state/models.ts";
import type { EnvironmentShellState } from "../state/shell.ts";
import { createEnvironmentThreadShellAtoms } from "../state/threadShell.ts";
import { linkCandidates, linkCandidateThreads } from "../linkGroups.ts";
import {
  isPersonalAgentRequestThreadId,
  personalAgentRequestThreadId,
  withoutPersonalAgentRequestThreads,
  withoutPersonalAgentThreads,
} from "./personalAgentThreads.ts";

const environmentId = EnvironmentId.make("env");
const agentWindowId = "personal-agent-7d3c1a2e-58a1-4f8e-9c2b-1f0e6a9b4d21";
const requestId = personalAgentRequestThreadId("areq_1");
const workId = ThreadId.make("personal-agent-work-areq_1");
const plainId = ThreadId.make("thread-plain");
const ids = (threads: ReadonlyArray<{ readonly id: string }>) => threads.map(({ id }) => id);

describe("personal agent request threads", () => {
  it("tells request threads from the agent's window, approved work and other threads", () => {
    expect(requestId).toBe("personal-agent-req-areq_1");
    expect(isPersonalAgentRequestThreadId(requestId)).toBe(true);
    expect(isPersonalAgentRequestThreadId(agentWindowId)).toBe(false);
    expect(isPersonalAgentRequestThreadId(workId)).toBe(false);
    expect(isPersonalAgentRequestThreadId(plainId)).toBe(false);
  });

  it("leaves request threads out of a list and keeps a list without them as it is", () => {
    const listed = [{ id: plainId }, { id: workId }];
    expect(withoutPersonalAgentRequestThreads(listed)).toBe(listed);
    expect(withoutPersonalAgentRequestThreads([...listed, { id: requestId }])).toEqual(listed);
  });

  it("leaves the agent's window out only on the agent's environment", () => {
    const threads = [
      { id: plainId, environmentId },
      { id: agentWindowId, environmentId },
      { id: agentWindowId, environmentId: "other" },
      { id: requestId, environmentId },
    ];
    expect(
      withoutPersonalAgentThreads(threads, { threadId: agentWindowId, environmentId }),
    ).toEqual([
      { id: plainId, environmentId },
      { id: agentWindowId, environmentId: "other" },
    ]);
    expect(withoutPersonalAgentThreads(threads, null)).toHaveLength(3);
  });
});

function makeShellAtoms() {
  const snapshot: OrchestrationV2ShellSnapshot = {
    ...v2ShellSnapshot,
    threads: [
      { ...v2ThreadShell, id: plainId },
      { ...v2ThreadShell, id: requestId, title: "Request areq_1" },
      { ...v2ThreadShell, id: workId },
    ],
  };
  const catalogValueAtom = Atom.make({
    isReady: true,
    entries: new Map([
      [
        environmentId,
        {
          target: new PrimaryConnectionTarget({
            environmentId,
            label: "Environment",
            httpBaseUrl: "https://example.test",
            wsBaseUrl: "wss://example.test",
          }),
          profile: Option.none(),
          enabled: true,
        },
      ],
    ]),
  });
  return createEnvironmentThreadShellAtoms({
    catalogValueAtom,
    snapshotAtom: () => Atom.make<OrchestrationV2ShellSnapshot | null>(snapshot),
    connectionPhaseAtom: () => Atom.make<EnvironmentConnectionPhase>("connected"),
    shellStateAtom: () =>
      Atom.make<Pick<EnvironmentShellState, "status" | "removedAt">>({
        status: "live",
        removedAt: new Map(),
      }),
    threadFamilyAtom: () =>
      Atom.make<AsyncResult.AsyncResult<OrchestrationV2ThreadFamily, unknown>>(
        AsyncResult.initial(),
      ),
    hiddenThreadTagsAtom: () => Atom.make(null),
    threadGroupsEnabledAtom: () => Atom.make(true),
  });
}

describe("thread lists leave request threads out", () => {
  it("in navigation, search, pickers and their counts, while reads by id still find them", () => {
    const registry = AtomRegistry.make();
    const shells = makeShellAtoms();

    // The thread list and iPad sidebar, search, then palettes and pickers.
    expect(ids(registry.get(shells.navigationThreadShellsAtom))).toEqual([plainId, workId]);
    expect(ids(registry.get(shells.liveNavigationThreadShellsAtom))).toEqual([plainId, workId]);
    expect(ids(registry.get(shells.visibleThreadShellsAtom))).toEqual([plainId, workId]);
    expect(ids(registry.get(shells.quietThreadShellsAtom))).toEqual([plainId, workId]);

    expect(ids(registry.get(shells.threadShellsAtom))).toContain(requestId);
    expect(
      registry.get(shells.threadShellAtom({ environmentId, threadId: requestId }))?.title,
    ).toBe("Request areq_1");
  });

  it("in the archive", () => {
    const registry = AtomRegistry.make();
    const page: OrchestrationV2ArchivedShellSnapshot = {
      schemaVersion: 1,
      snapshotSequence: 1,
      projects: [v2Project],
      threads: [
        { ...v2ThreadShell, id: requestId },
        { ...v2ThreadShell, id: plainId },
      ],
    };
    const archived = createArchivedThreadSnapshotsAtomFamily<Error>({
      getSnapshotAtom: () => Atom.make(AsyncResult.success(page)),
      hiddenThreadTagsAtom: () => Atom.make(null),
      hiddenThreadKeysAtom: Atom.make((): ReadonlySet<string> => new Set()),
      liveThreadRefsAtom: Atom.make((): ReadonlyArray<ScopedThreadRef> => []),
      anyEnvironmentHidingAtom: Atom.make(false),
      labelPrefix: "test:archived",
    });
    const state = registry.get(archived(makeArchivedThreadsEnvironmentKey([environmentId])));
    expect(state.snapshots.flatMap(({ snapshot }) => ids(snapshot.threads))).toEqual([plainId]);
  });
});

describe("link pickers that read every shell leave request threads out", () => {
  it("in the Link-with sheet and the composer's /link", () => {
    const shell = (id: ThreadId, title: string) =>
      ({
        environmentId,
        id,
        title,
        archivedAt: null,
        deletedAt: null,
        updatedAt: "2026-12-24T00:00:00.000Z",
        lineage: { parentThreadId: null, relationshipToParent: null },
      }) as EnvironmentThreadShell;
    const current = ThreadId.make("thread-current");
    const shells = [
      shell(current, "Current"),
      shell(plainId, "Plain"),
      shell(requestId, "Request areq_1"),
      shell(workId, "Approved work"),
    ];

    const offered = linkCandidates({
      current: { environmentId, threadId: current },
      shells,
      accountEnvironments: new Map(),
      sharedThreads: [],
    });
    expect(offered.map(({ ref }) => ref.threadId)).toEqual([plainId, workId]);
    expect(ids(linkCandidateThreads(shells, environmentId, current))).toEqual([plainId, workId]);
  });
});
