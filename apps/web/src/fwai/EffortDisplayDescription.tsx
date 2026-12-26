import { useGT, useMessages } from "gt-react";

import { reasoningLevelName } from "./storedNames";

/** Settings → Appearance: names the level as the composer does. */
export function EffortDisplayDescription() {
  const gt = useGT();
  const level = reasoningLevelName("High", useMessages());
  return gt`Show reasoning effort in the composer as its name, such as ${{ level }}, or as bars.`;
}
