import { type FwaiAccountState, fwaiAccessPermitsUse } from "@t3tools/client-runtime/account";

export type FwaiAccountGate = "open" | "loading" | "signIn" | "subscriptionRequired";

/** What the app root shows. Null state means this build has no cloud config, so nothing is gated. */
export function fwaiAccountGate(state: FwaiAccountState | null): FwaiAccountGate {
  if (state === null) return "open";
  switch (state.status) {
    case "loading":
      return "loading";
    case "signedOut":
    case "codeRequired":
      return "signIn";
    case "signedIn":
      return fwaiAccessPermitsUse(state.access) ? "open" : "subscriptionRequired";
  }
}
