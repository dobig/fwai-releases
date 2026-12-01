/**
 * fwai: stands in for `@clerk/react` (mapped in tsconfig.json paths, which Vite follows) so
 * upstream's Clerk call sites run unchanged on the fwai gateway account. Only the API those call
 * sites use is here; options Clerk needs (JWT templates, redirect URLs) are accepted and ignored.
 */
import type { CloudAccountSource } from "@t3tools/client-runtime/relay";

import { getFwaiAccountSession } from "./session";
import { openFwaiSignIn, useFwaiAuth } from "./useFwaiAccount";

export interface ClerkProviderProps {
  /** Clerk's theming; nothing renders Clerk's UI, so any shape upstream writes is accepted. */
  readonly appearance?: Readonly<Record<string, unknown>>;
}

export function useAuth(_options?: { readonly treatPendingAsSignedOut?: boolean }) {
  const { getToken, ...auth } = useFwaiAuth();
  return { ...auth, getToken: (_options?: unknown) => getToken() };
}

interface FwaiClerk extends CloudAccountSource {
  readonly session: { readonly getToken: (options?: unknown) => Promise<string | null> } | null;
  readonly openSignIn: (props?: unknown) => void;
  readonly signOut: (options?: unknown) => Promise<void>;
  /** Clerk's script load state; the gateway account has no script to fail. */
  readonly status: "ready" | "error";
}

const noListener = () => () => undefined;

const clerk: FwaiClerk = {
  status: "ready" as "ready" | "error",
  get session() {
    const account = getFwaiAccountSession();
    return account?.getState().status === "signedIn"
      ? { getToken: () => account.getAccessToken() }
      : null;
  },
  addListener: (listener) => getFwaiAccountSession()?.addListener(listener) ?? noListener(),
  openSignIn: () => openFwaiSignIn(),
  signOut: async () => {
    await getFwaiAccountSession()?.signOut();
  },
};

// oxlint-disable-next-line t3code/no-hookless-use-function -- Clerk's name; it returns a module singleton
export function useClerk(): FwaiClerk {
  return clerk;
}
