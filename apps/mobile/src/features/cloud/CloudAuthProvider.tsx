import { useEffect, type ReactNode } from "react";
import { AppState } from "react-native";

import { cloudAccountService, deactivateCloudRelayAccount } from "./cloudAccountService";
import { fwaiAccountSession } from "./fwaiAccount";

if (fwaiAccountSession) {
  // The service observes the session for the app's lifetime without a React subscription.
  cloudAccountService.attach(fwaiAccountSession);
  void fwaiAccountSession.start();
} else {
  // Without cloud config no account can ever activate, so drop anything a
  // previous build with cloud enabled left registered.
  deactivateCloudRelayAccount();
}

export function CloudAuthProvider(props: { readonly children: ReactNode }) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens to AppState while mounted to recheck account access on resume
  useEffect(() => {
    if (!fwaiAccountSession) return;
    const session = fwaiAccountSession;
    // A plan can lapse or be granted while the app sits in the background.
    const subscription = AppState.addEventListener("change", (status) => {
      if (status === "active") void session.checkAccess();
    });
    return () => subscription.remove();
  }, []);

  return props.children;
}
