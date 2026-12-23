import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";

import { serverEnvironment } from "../../state/server";

/** The server's CLI download source, which the setup commands follow. */
export function useFwaiCliDownloadSource(environmentId: EnvironmentId) {
  return useAtomValue(serverEnvironment.configValueAtom(environmentId))?.fwaiCliDownloadSource;
}
