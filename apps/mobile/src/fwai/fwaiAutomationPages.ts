// fwai: the Automations lane's older pages on mobile (see `createFwaiAutomationPageAtoms`), and the
// folder's "Show more" state, shared by the phone list and the iPad sidebar for the session.
import {
  AUTOMATION_PAGE_SIZE,
  createFwaiAutomationPageAtoms,
  nextAutomationPages,
} from "@t3tools/client-runtime/state/fwai-automation-threads";
import type { OlderSettledScope } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../state/atom-registry";
import { environmentShell } from "../state/shell";

export const automationPages = createFwaiAutomationPageAtoms(
  connectionAtomRuntime,
  environmentShell.stateAtom,
);

/** Rows the open folder lists. */
export const automationsLimitAtom = Atom.make(AUTOMATION_PAGE_SIZE).pipe(
  Atom.keepAlive,
  Atom.withLabel("fwai-automations-limit"),
);

/** Older pages asked for, per environment, for the list's scope (`scopeKey`). */
export const automationsRequestedAtom = Atom.make<{
  readonly scopeKey: string;
  readonly pages: ReadonlyMap<EnvironmentId, number>;
}>({ scopeKey: "", pages: new Map() }).pipe(
  Atom.keepAlive,
  Atom.withLabel("fwai-automations-requested"),
);

/** What "Show more" acts on; plain data, so the list item compares by value. */
export interface AutomationsMore {
  readonly hidden: number;
  /** Older threads not loaded yet, which the next pages read. */
  readonly unloaded: number;
  readonly scopeKey: string;
  readonly requested: ReadonlyArray<readonly [OlderSettledScope, number]>;
  readonly state?: "loading" | "failed";
}

/** Lists the next rows, reading the next page of every environment that has one, or retries. */
export function showMoreAutomations(more: AutomationsMore): void {
  if (more.state === "loading") return;
  const shelf = appAtomRegistry.get(automationPages.shelfAtom(more.requested));
  if (more.state === "failed") {
    for (const [scope, pages] of more.requested) {
      if (shelf.get(scope.environmentId)?.status === "failed") {
        automationPages.retry(appAtomRegistry, scope, pages);
      }
    }
    return;
  }
  appAtomRegistry.set(
    automationsLimitAtom,
    appAtomRegistry.get(automationsLimitAtom) + AUTOMATION_PAGE_SIZE,
  );
  if (more.hidden < AUTOMATION_PAGE_SIZE) {
    appAtomRegistry.set(automationsRequestedAtom, {
      scopeKey: more.scopeKey,
      pages: nextAutomationPages(
        new Map(more.requested.map(([scope, pages]) => [scope.environmentId, pages] as const)),
        shelf,
      ),
    });
  }
}
