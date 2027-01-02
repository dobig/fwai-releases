import { expect, it } from "vite-plus/test";

import { resolveThreadAlertKinds } from "./threadAlertKinds.ts";

// Mobile sends these as its push preferences: they stay what it sent before, in the same key
// order, which mobile-nitro's registration signature compares.
it.each([
  [undefined, true],
  [false, true],
  [true, false],
])(
  "keeps the mobile push alert kinds when only-when-needed is %s",
  (onlyWhenNeeded, completion) => {
    expect(JSON.stringify(resolveThreadAlertKinds(onlyWhenNeeded))).toBe(
      JSON.stringify({
        notifyOnApproval: true,
        notifyOnInput: true,
        notifyOnCompletion: completion,
        notifyOnFailure: true,
      }),
    );
  },
);
