import * as SecureStore from "expo-secure-store";
import * as Updates from "expo-updates";
import { getMessages, msg } from "gt-react-native";
import { Linking } from "react-native";

import * as Dialog from "../components/ui/Dialog";
import { whenProtectedDataAvailable } from "../lib/protectedData";
import { type FwaiUpdateAppRequest, fwaiUpdateAppRequest } from "./fwaiUpdateAppRequest";

// fwai: a prod update sent to a build below its line's minVersion asks the user to install a newer
// one (scripts/lib/fwai-mobile-support.ts). The prompt can be dismissed; the app keeps working and
// About keeps the way to the store.

/** Metro started with EXPO_PUBLIC_T3CODE_FWAI_UPDATE_APP_FIXTURE="<version> <url>" shows it in dev. */
const devFixture = (): FwaiUpdateAppRequest | null => {
  if (!__DEV__) return null;
  const [minVersion, url] = (process.env.EXPO_PUBLIC_T3CODE_FWAI_UPDATE_APP_FIXTURE ?? "").split(
    " ",
  );
  return fwaiUpdateAppRequest({ extra: { fwai: { updateApp: { minVersion, url } } } });
};

/** What the running update asks for; the built-in bundle never asks. */
export function currentFwaiUpdateAppRequest(): FwaiUpdateAppRequest | null {
  return devFixture() ?? (Updates.isEmbeddedLaunch ? null : fwaiUpdateAppRequest(Updates.manifest));
}

export function openFwaiUpdateApp(request: FwaiUpdateAppRequest) {
  void Linking.openURL(request.url).catch(() => {});
}

const DISMISSED_KEY = "fwai.update-app.dismissed";

/** Once per launch, until the user dismisses the request for this minVersion. */
export function installFwaiUpdateAppNotice(): () => void {
  let disposed = false;
  const request = currentFwaiUpdateAppRequest();
  if (!request) return () => {};
  void (async () => {
    try {
      await whenProtectedDataAvailable();
      if ((await SecureStore.getItemAsync(DISMISSED_KEY)) === request.minVersion) return;
    } catch {
      // Unreadable storage: asking again is better than never asking.
    }
    const m = await getMessages();
    if (disposed) return;
    Dialog.alert(
      m(msg("A newer version is available")),
      m(
        msg`This version no longer gets new features. Install version ${{ version: request.minVersion }} or later.`,
      ),
      [
        {
          text: m(msg("Later")),
          style: "cancel",
          onPress: () => {
            void SecureStore.setItemAsync(DISMISSED_KEY, request.minVersion).catch(() => {});
          },
        },
        {
          text: m(msg({ context: "button: install a newer version of the app" })`Update`),
          onPress: () => openFwaiUpdateApp(request),
        },
      ],
      { cancelable: false },
    );
  })();
  return () => {
    disposed = true;
  };
}
