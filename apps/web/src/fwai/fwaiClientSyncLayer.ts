import { ClientSyncEnvironment } from "@t3tools/client-runtime/relay";
import * as Layer from "effect/Layer";

import { FWAI_WEB_ENVIRONMENT } from "./fwaiFeatureEnvironment";

/** fwai: whether shares and the personal agent use the relay's message channel (`clientSync`). */
export const layerWebClientSync = Layer.succeed(ClientSyncEnvironment, FWAI_WEB_ENVIRONMENT);
