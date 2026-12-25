import { useFwaiAccount } from "../features/cloud/fwaiAccount";

/**
 * fwai: mobile has no Clerk. Upstream screens that read Clerk's `useAuth` read the fwai
 * account through this instead.
 */
export function useAuth(_options?: { readonly treatPendingAsSignedOut?: boolean }) {
  const status = useFwaiAccount()?.status;
  return {
    isLoaded: status !== undefined && status !== "loading",
    isSignedIn: status === "signedIn",
  };
}
