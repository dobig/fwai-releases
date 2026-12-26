// fwai: tells a new account sign-in from a restored session (dobig/fwai_code#828).
import type { FwaiAccountSession } from "@t3tools/client-runtime/account";

import { clearNewSignIn, recordNewSignIn } from "./generalModeSignIn";

const watched = new WeakSet<object>();

/**
 * Records each sign-in made in this window. A stored session goes from `loading` to `signedIn`, so
 * a restart, a reload and a token refresh are not sign-ins. Call before the session starts; it
 * lives as long as the app, since the account's views mount only after the sign-in.
 */
export function watchNewSignIns(session: Pick<FwaiAccountSession, "getState" | "subscribe">): void {
  if (watched.has(session)) return;
  watched.add(session);
  let previous = session.getState();
  session.subscribe(() => {
    const state = session.getState();
    const before = previous;
    previous = state;
    if (state.status === "signedOut") {
      if (before.status !== "signedOut") clearNewSignIn();
    } else if (state.status === "signedIn" && before.status !== "loading") {
      const same = before.status === "signedIn" && before.user.id === state.user.id;
      if (!same) recordNewSignIn(state.user.id);
    }
  });
}
