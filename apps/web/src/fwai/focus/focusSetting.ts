// fwai: Focus's Labs switch. It is a per-device choice, off by default, and only exists in builds
// that offer Focus (`FWAI_FOCUS`).
import * as Schema from "effect/Schema";

import { FWAI_FOCUS } from "../../fwaiFeatures";
import { useLocalStorage } from "../../hooks/useLocalStorage";

const FOCUS_ENABLED_KEY = "t3code:fwai-focus-enabled:v1";

export const FOCUS_PATH = "/focus";

/** The Labs switch's own value; `useFocusEnabled` is what the rest of the app reads. */
export function useFocusSwitch() {
  return useLocalStorage(FOCUS_ENABLED_KEY, false, Schema.Boolean);
}

/** Focus is offered by this build and switched on here. */
export function useFocusEnabled(): boolean {
  const [enabled] = useFocusSwitch();
  return FWAI_FOCUS && enabled;
}
