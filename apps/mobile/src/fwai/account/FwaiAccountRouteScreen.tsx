import { useNavigation } from "@react-navigation/native";
import { fwaiSignInAgainNotice } from "@t3tools/client-runtime/fwai-gateway";
import { useGT } from "gt-react-native";
import { useSyncExternalStore } from "react";
import { Platform, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { fwaiAccountSession, useFwaiAccount } from "../../features/cloud/fwaiAccount";
import { T3ConnectProfilePage } from "../../features/cloud/T3ConnectProfilePage";
import { fwaiConfirmedSignOut, useFwaiSignOutConfirm } from "../chat/signOutConfirm";
import { FwaiDeleteAccountButton } from "./DeleteAccountScreen";

// Signing in happens in the app-root gate; this page shows the signed-in account.
// Without cloud config the app has no entry point here and appLinking drops the deep link.
export function FwaiAccountRouteScreen() {
  const gt = useGT();
  const state = useFwaiAccount();
  const navigation = useNavigation();
  const session = fwaiAccountSession;
  const signInAgain = useSyncExternalStore(
    fwaiSignInAgainNotice.subscribe,
    fwaiSignInAgainNotice.get,
  );
  const confirmSignOut = useFwaiSignOutConfirm(fwaiConfirmedSignOut);
  if (!session || state?.status !== "signedIn") return null;
  const signOut = () => {
    fwaiSignInAgainNotice.clear();
    void session.signOut();
  };

  return (
    <View collapsable={false} className="flex-1 overflow-hidden bg-sheet">
      <SheetHeader
        presentation={Platform.OS === "android" ? "inline" : "native"}
        title={gt`fwai account`}
        onClose={() => navigation.goBack()}
      />
      <T3ConnectProfilePage
        header={
          <View collapsable={false} className="gap-3 px-6 pt-6">
            <View className="gap-0.5">
              <Text className="text-base text-foreground" numberOfLines={1}>
                {state.user.username}
              </Text>
              {state.user.email ? (
                <Text className="text-sm text-foreground-muted" numberOfLines={1}>
                  {state.user.email}
                </Text>
              ) : null}
            </View>
            {signInAgain ? (
              <View className="gap-2">
                <Text className="text-sm text-foreground-muted">
                  {gt`Sign in again so fwai can recognize this app.`}
                </Text>
                <Button label={gt`Sign in again`} onPress={signOut} />
              </View>
            ) : null}
            <Button label={gt`Sign out`} tone="danger" onPress={confirmSignOut} />
            <FwaiDeleteAccountButton />
          </View>
        }
      />
    </View>
  );
}
