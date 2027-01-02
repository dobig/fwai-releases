import { useLayoutEffect, useRef } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";

// The timeline remembers its folds only from scroll events; a fold that moves no
// scroll position (a short thread) was lost on the next thread switch. Not fixed upstream.
export function useFwaiRememberFolds(folds: readonly unknown[], remember: () => void) {
  const rememberStable = useStableCallback(remember);
  const seen = useRef(folds);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes committed folds to the module-level timeline position store
  useLayoutEffect(() => {
    if (folds.every((value, index) => value === seen.current[index])) return;
    seen.current = folds;
    rememberStable();
  });
}
