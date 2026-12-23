// fwai: Focus's state for web, desktop and mobile. Shells stream in from every computer
// already; request details are read only while a Focus screen is in front, for at most
// FOCUS_DETAIL_LIMIT threads, so leaving the screen drops every detail subscription it held.
import type { ScopedThreadRef } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { threadKey } from "../../state/entities.ts";
import type { EnvironmentProject, EnvironmentThreadShell } from "../../state/models.ts";
import { sameData } from "../../state/sameData.ts";
import type { PendingThreadRequests } from "../../state/threadRequests.ts";
import type { FocusThreadAccess } from "./focusApprovals.ts";
import { classifyFocus, type FocusClassification, type FocusEnvironment } from "./focusClassify.ts";
import {
  buildFocusDecisions,
  focusBadgeCount,
  selectFocusDetailThreads,
  type FocusDecision,
} from "./focusDecisions.ts";

export interface FocusAtomInputs {
  /** Every thread shell on every listed computer (`threadShellsAtom`). */
  readonly threadShellsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly projectsAtom: Atom.Atom<ReadonlyArray<EnvironmentProject>>;
  readonly environmentsAtom: Atom.Atom<ReadonlyArray<FocusEnvironment>>;
  readonly childThreadInputsAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  /** Subscribes to the thread's details while read (`pendingRequestsAtom`). */
  readonly pendingRequestsAtom: (ref: ScopedThreadRef) => Atom.Atom<PendingThreadRequests | null>;
  readonly accessAtom: (ref: ScopedThreadRef) => Atom.Atom<FocusThreadAccess>;
  /** The wall clock unless given. */
  readonly now?: () => number;
}

export interface FocusSnapshot extends FocusClassification {
  /** Oldest wait first. */
  readonly decisions: ReadonlyArray<FocusDecision>;
  /** Askers past the detail limit, shown as summary cards. */
  readonly collapsedCount: number;
  readonly badgeCount: number;
}

/**
 * The time a running thread last made progress, by what this client saw: a new `updatedAt`
 * dates it, and an `itemCount` change without one dates it to when it was seen.
 */
function createProgressTracker() {
  const seen = new Map<
    string,
    { readonly updatedAt: string; readonly itemCount: number; readonly since: number }
  >();
  return (shells: ReadonlyArray<EnvironmentThreadShell>, nowMs: number) => {
    const present = new Set<string>();
    for (const shell of shells) {
      if (shell.runtime?.status !== "running") continue;
      const key = threadKey({ environmentId: shell.environmentId, threadId: shell.id });
      present.add(key);
      const previous = seen.get(key);
      if (previous?.updatedAt === shell.updatedAt && previous.itemCount === shell.itemCount) {
        continue;
      }
      const updatedAt = Date.parse(shell.updatedAt);
      const since =
        previous?.updatedAt === shell.updatedAt || Number.isNaN(updatedAt) ? nowMs : updatedAt;
      seen.set(key, { updatedAt: shell.updatedAt, itemCount: shell.itemCount, since });
    }
    for (const key of seen.keys()) if (!present.has(key)) seen.delete(key);
    return (shell: EnvironmentThreadShell) =>
      seen.get(threadKey({ environmentId: shell.environmentId, threadId: shell.id }))?.since ??
      Date.parse(shell.updatedAt);
  };
}

/**
 * `next`, keeping each field that equals the previous value's, or the previous value itself when
 * nothing changed. Shells of running tasks arrive every few seconds with nothing Focus shows
 * changed, and readers must not re-render for them.
 */
function reuseUnchanged<A extends object>(previous: Option.Option<A>, next: A): A {
  if (Option.isNone(previous)) return next;
  const before = previous.value as Record<string, unknown>;
  let changed = false;
  const merged: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(next)) {
    const same = sameData(before[key], value);
    merged[key] = same ? before[key] : value;
    changed ||= !same;
  }
  return changed ? (merged as A) : previous.value;
}

export function createFocusAtoms(input: FocusAtomInputs) {
  /** Set true while a Focus screen is in front, false as soon as it leaves. */
  const foregroundAtom = Atom.make(false).pipe(Atom.keepAlive, Atom.withLabel("focus:foreground"));
  /** Bump when `nextDueAt` passes; Focus reads the clock again. */
  const tickAtom = Atom.make(0).pipe(Atom.keepAlive, Atom.withLabel("focus:tick"));

  // oxlint-disable-next-line effecttsgo/global-date -- atom reads are synchronous; stuck and snooze checks need the wall clock
  const now = input.now ?? (() => Date.now());
  const progress = createProgressTracker();
  const classificationAtom = Atom.make((get): FocusClassification => {
    get(tickAtom);
    const nowMs = now();
    const shells = get(input.threadShellsAtom);
    const next = classifyFocus({
      shells,
      projects: get(input.projectsAtom),
      environments: get(input.environmentsAtom),
      childInputs: (ref) => get(input.childThreadInputsAtom(ref)),
      access: (ref) => get(input.accessAtom(ref)),
      nowMs,
      progressSince: progress(shells, nowMs),
    });
    return reuseUnchanged(get.self<FocusClassification>(), next);
  }).pipe(Atom.withLabel("focus:classification"));

  const detailsAtom = Atom.make((get) => {
    const attention = get(classificationAtom).attention;
    const selection = selectFocusDetailThreads(attention);
    if (!get(foregroundAtom)) {
      return { details: new Map<string, PendingThreadRequests | null>(), selection };
    }
    const details = new Map(
      selection.expanded.map((ref) => [threadKey(ref), get(input.pendingRequestsAtom(ref))]),
    );
    return { details, selection };
  }).pipe(Atom.withLabel("focus:details"));

  const snapshotAtom = Atom.make((get): FocusSnapshot => {
    const classification = get(classificationAtom);
    const { details, selection } = get(detailsAtom);
    const decisions = buildFocusDecisions({
      attention: classification.attention,
      details: (asker) => details.get(threadKey(asker)),
      access: (ref) => get(input.accessAtom(ref)),
    });
    return reuseUnchanged(get.self<FocusSnapshot>(), {
      ...classification,
      decisions,
      collapsedCount: get(foregroundAtom)
        ? selection.collapsedCount
        : selection.expanded.length + selection.collapsedCount,
      badgeCount: focusBadgeCount(decisions),
    });
  }).pipe(Atom.withLabel("focus:snapshot"));

  const badgeCountAtom = Atom.make((get) => get(snapshotAtom).badgeCount).pipe(
    Atom.withLabel("focus:badge-count"),
  );

  return { foregroundAtom, tickAtom, classificationAtom, snapshotAtom, badgeCountAtom };
}
