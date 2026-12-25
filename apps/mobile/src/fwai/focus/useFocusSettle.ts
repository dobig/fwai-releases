// fwai: settling finished tasks from Focus, with the thread list's undo. Live, the thread list's
// own settle runs and alerts on failures; the fixture settles through its own action, so its
// read-only and fail-once tasks fail as a computer would, and the reason comes back here.
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts";

import { showThreadUndoNotice } from "../../features/home/thread-undo-notice";
import { useThreadListActions } from "../../features/home/useThreadListActions";
import { appAtomRegistry } from "../../state/atom-registry";
import { focusFailureMessage } from "./focusActions";
import type { FocusModel } from "./focusState";

export interface FocusSettleFailure {
  readonly count: number;
  readonly reason: string | null;
}

/** Settles `refs`; resolves with what failed, if anything, for the screen to say. */
export function useFocusSettle(model: FocusModel) {
  const { settleThread, settleThreads } = useThreadListActions();
  return async (refs: ReadonlyArray<ScopedThreadRef>): Promise<FocusSettleFailure | null> => {
    if (refs.length === 0) return null;
    const { fixture } = model;
    if (fixture) {
      const results = refs.map((ref) => ({ ref, result: fixture.setSettled(ref, true) }));
      const settled = results.flatMap(({ ref, result }) =>
        result._tag === "Success" ? [ref] : [],
      );
      const failed = results.filter(({ result }) => result._tag !== "Success");
      if (settled.length > 0) {
        let current = true;
        showThreadUndoNotice({
          action: "Settled",
          count: settled.length,
          claim: { isCurrent: () => current, finish: () => (current = false) },
          undo: async () => {
            for (const ref of settled) fixture.setSettled(ref, false);
          },
        });
      }
      return failed.length === 0
        ? null
        : { count: failed.length, reason: focusFailureMessage(failed[0]!.result) };
    }
    const keys = new Set(refs.map(threadKey));
    const shells = appAtomRegistry
      .get(model.shellsAtom)
      .filter((shell) =>
        keys.has(threadKey({ environmentId: shell.environmentId, threadId: shell.id })),
      );
    if (shells.length === 1) await settleThread(shells[0]!);
    else if (shells.length > 1) await settleThreads(shells);
    return null;
  };
}
