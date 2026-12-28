import { useAtomValue } from "@effect/atom-react";
import type { FwaiDesktopHotUpdateState } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { Atom } from "effect/reactivity";
import { msg, useMessages } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

const hotUpdates = Stream.callback<FwaiDesktopHotUpdateState | null>((queue) =>
  Effect.gen(function* () {
    const bridge = typeof window === "undefined" ? undefined : window.desktopBridge?.fwaiHotUpdate;
    if (bridge === undefined) {
      Queue.offerUnsafe(queue, null);
      return yield* Effect.never;
    }
    let received = false;
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        bridge.onState((state) => {
          received = true;
          Queue.offerUnsafe(queue, state);
        }),
      ),
      (stop) => Effect.sync(stop),
    );
    const initial = yield* Effect.promise(() => bridge.getState().catch(() => null));
    if (!received) Queue.offerUnsafe(queue, initial);
    return yield* Effect.never;
  }),
);

const fwaiDesktopHotUpdateStateAtom = Atom.make(hotUpdates, { initialValue: null }).pipe(
  Atom.keepAlive,
  Atom.withLabel("desktop:fwai-hot-update-state"),
);

function useFwaiDesktopHotUpdateState(): FwaiDesktopHotUpdateState | null {
  return AsyncResult.getOrElse(useAtomValue(fwaiDesktopHotUpdateStateAtom), () => null);
}

const shortCommit = (commit: string) => commit.slice(0, 7);

/**
 * The app version as Settings shows it: with the hot update's short commit, or marked built-in
 * when this launch runs what the package ships, as after going back from a failed update.
 */
function fwaiAppVersionLabel(
  version: string,
  state: FwaiDesktopHotUpdateState | null,
  resolve: MessageResolver,
): string {
  if (state === null || !state.enabled) return version;
  if (state.running.builtin) return resolve(msg`${{ version }} (built-in)`);
  return `${state.running.version} (${shortCommit(state.running.commit)})`;
}

export function useFwaiAppVersionLabel(version: string): string {
  return fwaiAppVersionLabel(version, useFwaiDesktopHotUpdateState(), useMessages());
}

/**
 * The commit of the web client and server this launch runs: the hot update's manifest, or the
 * package's record for the built-in version. Null outside the desktop app or when unknown.
 */
export function useFwaiRunningCommit(): string | null {
  const state = useFwaiDesktopHotUpdateState();
  return state?.running.commit || null;
}

/** Settings' update status after a hot update failed to start and this app went back. */
function fwaiHotUpdateRollbackNote(
  state: FwaiDesktopHotUpdateState | null,
  resolve: MessageResolver,
): string | null {
  const failed = state?.enabled ? state.rolledBack : null;
  if (failed === null || failed === undefined) return null;
  return resolve(
    msg`Update ${{ version: failed.version }} (${{ commit: shortCommit(failed.commit) }}) did not start, so this app went back.`,
  );
}

export function useFwaiHotUpdateRollbackNote(): string | null {
  return fwaiHotUpdateRollbackNote(useFwaiDesktopHotUpdateState(), useMessages());
}
