import { fwaiAccessPermitsUse, type FwaiAccountSession } from "@t3tools/client-runtime/account";
import { type ReactNode, useEffect, useState } from "react";

import { ManagedRelayAuthProvider } from "../cloud/managedAuth";
import { FwaiLocalCloudLink } from "../fwai/cloudLink/FwaiLocalCloudLink";
import { FwaiNewSignInSetup } from "../fwai/generalMode/FwaiNewSignInSetup";
import { watchNewSignIns } from "../fwai/generalMode/watchNewSignIns";
import { FwaiAttestationSync } from "../fwaiGateway/FwaiAttestationSync";
import { I18nProvider } from "../i18n/I18nProvider";
import { isGuestPage } from "../guestPage";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import {
  FwaiAccountLoadingScreen,
  FwaiSignedOutScreen,
  FwaiSignInCodeScreen,
  FwaiSubscriptionRequiredScreen,
} from "./FwaiAccountScreens";
import { getFwaiAccountSession } from "./session";
import { useFwaiAccount } from "./useFwaiAccount";

/** Loaded only when this build and origin have account features; gates the whole app on sign-in. */
export default function FwaiAccountShell({ children }: { readonly children: ReactNode }) {
  const session = getFwaiAccountSession();
  if (!session) return children;
  // The relay follows the account (through the clerkShim) for as long as the app runs.
  return (
    <ManagedRelayAuthProvider>
      <FwaiAccountGate session={session}>{children}</FwaiAccountGate>
    </ManagedRelayAuthProvider>
  );
}

function FwaiAccountGate({
  session,
  children,
}: {
  readonly session: FwaiAccountSession;
  readonly children: ReactNode;
}) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the stored account session once
  useEffect(() => {
    watchNewSignIns(session);
    void session.start();
  }, [session]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-checks fwai access when the app returns to the foreground
  useEffect(() => {
    const recheck = () => {
      if (document.visibilityState === "visible") void session.checkAccess();
    };
    document.addEventListener("visibilitychange", recheck);
    window.addEventListener("focus", recheck);
    return () => {
      document.removeEventListener("visibilitychange", recheck);
      window.removeEventListener("focus", recheck);
    };
  }, [session]);

  const state = useFwaiAccount();
  // Guests open shared threads without an account.
  const [guestPage] = useState(isGuestPage);
  // A restored session opens the app while its first access check runs; a fresh
  // sign-in waits for it so an account without access never sees the app.
  const [signedInHere, setSignedInHere] = useState(false);
  if (!signedInHere && (state.status === "signedOut" || state.status === "codeRequired")) {
    setSignedInHere(true);
  }

  if (guestPage) return children;
  // These screens stand above AppRoot, which provides the translations to everything else.
  switch (state.status) {
    case "loading":
      return <FwaiAccountLoadingScreen />;
    case "signedOut":
      return (
        <I18nProvider>
          <FwaiSignedOutScreen session={session} error={state.error} />
        </I18nProvider>
      );
    case "codeRequired":
      return (
        <I18nProvider>
          <FwaiSignInCodeScreen
            session={session}
            emailHint={state.emailHint}
            codeSent={state.codeSent}
            error={state.error}
          />
        </I18nProvider>
      );
    case "signedIn":
      if (!fwaiAccessPermitsUse(state.access)) {
        return (
          <I18nProvider>
            <FwaiSubscriptionRequiredScreen session={session} user={state.user} />
          </I18nProvider>
        );
      }
      if (state.access === "checking" && signedInHere) return <FwaiAccountLoadingScreen />;
      return (
        <>
          {children}
          {/* Outside AppRoot's provider these would open their own server connection and see its
              state at different times. */}
          <AppAtomRegistryProvider>
            <FwaiAttestationSync accountId={state.user.id} />
            <FwaiLocalCloudLink accountId={state.user.id} username={state.user.username} />
            <FwaiNewSignInSetup accountId={state.user.id} username={state.user.username} />
          </AppAtomRegistryProvider>
        </>
      );
  }
}
