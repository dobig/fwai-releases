// fwai: pages of the Automations lane below the snapshot's fixed `fwaiOlderSettledAutomations` cut,
// read with `getOlderSettledThreads` (`fwaiAutomations`) per project scope; the rows join the
// thread list through `createThreadFamilyAtoms(...).mountRows`, as Settled's do.
import {
  isOlderSettledAutomationShell,
  ORCHESTRATION_V2_WS_METHODS,
  type EnvironmentId,
  type FwaiOlderSettledAutomations,
  type OrchestrationV2OlderSettledCursor,
  type OrchestrationV2SearchThreadsInput,
  type OrchestrationV2ThreadFamily,
  type OrchestrationV2ThreadShell,
  type ProjectId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import { request } from "../rpc/client.ts";
import type { OlderSettledScope } from "./olderSettledThreads.ts";
import { createEnvironmentQueryAtomFamily, selectEnvironmentQueryData } from "./runtime.ts";
import type { EnvironmentShellState } from "./shell.ts";
import { threadFamilyRead } from "./threadFamilies.ts";

/** Rows per page, and per "Show more" step of the folder. */
export const AUTOMATION_PAGE_SIZE = 25;

/** Where this session's snapshot cut the lane, and how many of its threads are older per project. */
export interface AutomationLane {
  readonly before: FwaiOlderSettledAutomations["before"];
  readonly beforeMs: number;
  readonly counts: ReadonlyMap<ProjectId, number>;
}

/** The pages read below a scope's cut; a null frontier means none is left to read. */
export interface AutomationPages {
  readonly lane: AutomationLane | null;
  readonly pages: number;
  readonly reads: ReadonlyArray<OrchestrationV2ThreadFamily>;
  readonly frontier: OrchestrationV2OlderSettledCursor | null;
  readonly status: "ready" | "pending" | "failed";
}

const NO_PAGES: AutomationPages = {
  lane: null,
  pages: 0,
  reads: [],
  frontier: null,
  status: "ready",
};

const scopedCount = (lane: AutomationLane, projectIds: ReadonlyArray<ProjectId> | null) => {
  let count = 0;
  if (projectIds === null) {
    for (const value of lane.counts.values()) count += value;
  } else {
    for (const projectId of projectIds) count += lane.counts.get(projectId) ?? 0;
  }
  return count;
};

const sortScope = (scope: OlderSettledScope): OlderSettledScope => ({
  environmentId: scope.environmentId,
  projectIds: scope.projectIds === null ? null : [...scope.projectIds].sort(),
});

const pagesKey = (scope: OlderSettledScope, pages: number) =>
  JSON.stringify([scope.environmentId, sortScope(scope).projectIds, pages]);

/** The lane's cut in this session's snapshot; deltas keep it, a new snapshot replaces it. */
function createAutomationLaneAtom<E>(
  shellStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentShellState, E>>,
) {
  return Atom.family((environmentId: EnvironmentId) => {
    let previous: AutomationLane | null = null;
    let source: unknown = null;
    return Atom.make((get): AutomationLane | null => {
      const state = AsyncResult.getOrElse(get(shellStateAtom(environmentId)), () => null);
      const snapshot = state === null ? null : Option.getOrNull(state.snapshot);
      const cut = snapshot?.fwaiOlderSettledAutomations;
      // A cached shell (generation 0) waits for this session's snapshot.
      if (state === null || cut === undefined || state.generation === 0) return null;
      if (cut !== source) {
        source = cut;
        previous = {
          before: cut.before,
          beforeMs: DateTime.toEpochMillis(DateTime.makeUnsafe(cut.before)),
          counts: new Map(cut.counts.map(({ projectId, count }) => [projectId, count] as const)),
        };
      }
      return previous;
    }).pipe(Atom.withLabel(`environment-fwai-automation-lane:${environmentId}`));
  });
}

export function createFwaiAutomationPageAtoms<R, ER, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
  shellStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentShellState, E>>,
) {
  const pageReadAtom = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:orchestration:fwai-automation-page",
    staleTimeMs: Number.POSITIVE_INFINITY,
    idleTtlMs: 0,
    execute: Effect.fn("FwaiAutomationPages.readPage")(function* (input: {
      readonly generation: number;
      readonly projectIds: ReadonlyArray<ProjectId> | null;
      readonly before: OrchestrationV2OlderSettledCursor;
    }) {
      return yield* request(ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads, {
        before: input.before,
        ...(input.projectIds === null ? {} : { projectIds: input.projectIds }),
        limit: AUTOMATION_PAGE_SIZE,
        compactShell: true,
        compactIds: true,
        fwaiAutomations: true,
      });
    }),
  });

  const laneAtom = createAutomationLaneAtom(shellStateAtom);

  const pagesAtom = Atom.family((key: string) => {
    const [environmentId, projectIds, pages] = JSON.parse(key) as [
      EnvironmentId,
      ReadonlyArray<ProjectId> | null,
      number,
    ];
    let previous = NO_PAGES;
    const keep = (next: AutomationPages): AutomationPages => {
      const same =
        next.lane === previous.lane &&
        next.status === previous.status &&
        next.frontier?.settledAt === previous.frontier?.settledAt &&
        next.frontier?.threadId === previous.frontier?.threadId &&
        next.reads.length === previous.reads.length &&
        next.reads.every((read, index) => read === previous.reads[index]);
      if (!same) previous = next;
      return previous;
    };
    return Atom.make((get) => {
      const lane = get(laneAtom(environmentId));
      if (lane === null) return keep(NO_PAGES);
      const generation = AsyncResult.getOrElse(
        get(shellStateAtom(environmentId)),
        () => null,
      )?.generation;
      // Nothing older in scope: no read, so "Show more" never pages in nothing.
      let frontier: OrchestrationV2OlderSettledCursor | null =
        scopedCount(lane, projectIds) === 0 ? null : { settledAt: lane.before };
      const reads: OrchestrationV2ThreadFamily[] = [];
      for (let index = 0; index < pages && frontier !== null; index += 1) {
        const result = get(
          pageReadAtom({
            environmentId,
            input: { generation: generation ?? 0, projectIds, before: frontier },
          }),
        );
        const page = selectEnvironmentQueryData(result);
        if (page === null) {
          return keep({
            lane,
            pages,
            reads,
            frontier,
            status: threadFamilyRead(result) === "failed" ? "failed" : "pending",
          });
        }
        reads.push(page);
        const last = page.threads.at(-1);
        frontier =
          page.threads.length < AUTOMATION_PAGE_SIZE || last?.settledAt == null
            ? null
            : { settledAt: DateTime.formatIso(last.settledAt), threadId: last.id };
      }
      return keep({ lane, pages, reads, frontier, status: "ready" });
    }).pipe(Atom.withLabel(`environment-fwai-automation-pages:${key}`));
  });

  /** Each scope's pages, keyed like `shelfAtom`'s input, for one read per render. */
  const shelfAtom = Atom.family((key: string) => {
    const entries = JSON.parse(key) as ReadonlyArray<readonly [OlderSettledScope, number]>;
    return Atom.make(
      (get): ReadonlyMap<EnvironmentId, AutomationPages> =>
        new Map(
          entries.map(([scope, pages]) => [
            scope.environmentId,
            get(pagesAtom(pagesKey(scope, pages))),
          ]),
        ),
    ).pipe(Atom.withLabel(`environment-fwai-automation-shelf:${key}`));
  });

  return {
    /** Pages per scope; `requested` lists how many each scope has asked for. */
    shelfAtom: (requested: ReadonlyArray<readonly [OlderSettledScope, number]>) =>
      shelfAtom(
        JSON.stringify(
          requested
            .map(([scope, pages]) => [sortScope(scope), pages] as const)
            .sort(([left], [right]) => left.environmentId.localeCompare(right.environmentId)),
        ),
      ),
    /** A scope's page rows, for `createThreadFamilyAtoms(...).mountRows`, under `rowsKey`. */
    pageRowsAtom: (scope: OlderSettledScope, pages: number) =>
      Atom.map(pagesAtom(pagesKey(scope, pages)), (value) => value.reads),
    rowsKey: (scope: OlderSettledScope, pages: number) =>
      `fwai-automations:${pagesKey(scope, pages)}`,
    /** Reads a failed page again. */
    retry: (registry: AtomRegistry.AtomRegistry, scope: OlderSettledScope, pages: number) => {
      const state = AsyncResult.getOrElse(
        registry.get(shellStateAtom(scope.environmentId)),
        () => null,
      );
      const result = registry.get(pagesAtom(pagesKey(scope, pages)));
      if (state === null || result.status !== "failed" || result.frontier === null) return;
      registry.refresh(
        pageReadAtom({
          environmentId: scope.environmentId,
          input: {
            generation: state.generation,
            projectIds: sortScope(scope).projectIds,
            before: result.frontier,
          },
        }),
      );
    },
  };
}

/**
 * Whether "Show more" can read older rows: a scope has a next page, and before its first page some
 * thread is left to load. The counts include older rows the snapshot already holds.
 */
export function automationsReadable(
  shelf: ReadonlyMap<EnvironmentId, AutomationPages>,
  unloaded: number,
): boolean {
  for (const pages of shelf.values()) {
    if (pages.status === "ready" && pages.frontier !== null && (pages.pages > 0 || unloaded > 0)) {
      return true;
    }
  }
  return false;
}

/** Every scope's next page: one more for each that has more to read. */
export function nextAutomationPages(
  requested: ReadonlyMap<EnvironmentId, number>,
  shelf: ReadonlyMap<EnvironmentId, AutomationPages>,
): ReadonlyMap<EnvironmentId, number> {
  const next = new Map(requested);
  for (const [environmentId, pages] of shelf) {
    // With no page read yet, the frontier is the scope's cut.
    if (pages.status === "ready" && pages.frontier !== null) {
      next.set(environmentId, (requested.get(environmentId) ?? 0) + 1);
    }
  }
  return next;
}

type LaneRow = Pick<
  OrchestrationV2ThreadShell,
  | "projectId"
  | "lineage"
  | "delegatedFrom"
  | "settledOverride"
  | "settledAt"
  | "fwaiScheduledTaskId"
>;

/**
 * Older settled automation threads in scope that this client does not hold: the server's counts
 * minus the older rows it has, or none once a scope has read every page. Add it to the folder's
 * rows for its count, and show the folder while it is above zero.
 */
export function unloadedAutomationCount(input: {
  readonly scopes: ReadonlyArray<OlderSettledScope>;
  readonly shelf: ReadonlyMap<EnvironmentId, AutomationPages>;
  /** Every row the client holds, in any section. */
  readonly threads: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly source: LaneRow;
  }>;
}): number {
  let unloaded = 0;
  for (const scope of input.scopes) {
    const pages = input.shelf.get(scope.environmentId);
    if (pages === undefined || pages.lane === null) continue;
    const { lane } = pages;
    if (pages.pages > 0 && pages.status === "ready" && pages.frontier === null) continue;
    let scoped = scopedCount(lane, scope.projectIds);
    for (const thread of input.threads) {
      if (
        thread.environmentId === scope.environmentId &&
        (scope.projectIds === null || scope.projectIds.includes(thread.source.projectId)) &&
        isOlderSettledAutomationShell(thread.source, lane.beforeMs)
      ) {
        scoped -= 1;
      }
    }
    unloaded += Math.max(0, scoped);
  }
  return unloaded;
}

/**
 * Older settled thread atoms whose search sends the lane's cut, so automation threads match below
 * the lane's own cut rather than Settled's: those settled after Settled's cut can be left out too.
 */
export function withAutomationLaneSearch<
  T extends {
    readonly searchAtom: (
      environmentId: EnvironmentId,
      input: OrchestrationV2SearchThreadsInput,
    ) => Atom.Atom<unknown>;
  },
  E,
>(
  atoms: T,
  shellStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentShellState, E>>,
): T {
  const laneAtom = createAutomationLaneAtom(shellStateAtom);
  const family = Atom.family((key: string) => {
    const [environmentId, input] = JSON.parse(key) as [
      EnvironmentId,
      OrchestrationV2SearchThreadsInput,
    ];
    return Atom.make((get) => {
      const lane = get(laneAtom(environmentId));
      return get(
        atoms.searchAtom(
          environmentId,
          lane === null ? input : { ...input, fwaiOlderAutomationsBefore: lane.before },
        ),
      );
    }).pipe(Atom.withLabel(`environment-fwai-automation-search:${key}`));
  });
  const searchAtom = (environmentId: EnvironmentId, input: OrchestrationV2SearchThreadsInput) =>
    family(JSON.stringify([environmentId, input]));
  return { ...atoms, searchAtom: searchAtom as T["searchAtom"] };
}
