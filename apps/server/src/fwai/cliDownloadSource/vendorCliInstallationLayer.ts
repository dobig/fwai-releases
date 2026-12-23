import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as VendorCliInstallation from "../../provider/VendorCliInstallation.ts";
import * as FwaiCliDownloadSource from "./FwaiCliDownloadSource.ts";
import { makeFwaiScriptRunner } from "./fwaiVendorScript.ts";

/** Upstream's vendor CLI installer, with the download source chosen per run. */
export const layer = Layer.effect(
  VendorCliInstallation.VendorCliInstallation,
  Effect.gen(function* () {
    const source = yield* FwaiCliDownloadSource.FwaiCliDownloadSource;
    const platform = yield* HostProcess.Platform;
    return yield* VendorCliInstallation.make({
      runScriptWith: makeFwaiScriptRunner(source, platform),
    });
  }),
).pipe(Layer.provideMerge(FwaiCliDownloadSource.layer));
