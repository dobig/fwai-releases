import { ClientSyncEnvironment } from "@t3tools/client-runtime/relay";
import Constants from "expo-constants";
import * as Layer from "effect/Layer";

import { mobileFeatureEnvironment } from "./fwaiFeatureEnvironment";

/** fwai: whether shares and the personal agent use the relay's message channel (`clientSync`). */
export const layerMobileClientSync = Layer.succeed(
  ClientSyncEnvironment,
  mobileFeatureEnvironment(Constants.expoConfig?.extra?.appVariant),
);
