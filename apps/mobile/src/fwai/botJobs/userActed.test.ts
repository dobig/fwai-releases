import { jobPlaceNow } from "@t3tools/client-runtime/fwai/bot-jobs/jobPlace";
import type { FwaiJobSummary } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { noteAct, watchForAct } from "./userActed";

it("a tap that still waits leads nowhere once the user did something else", async () => {
  const job = {
    owner: { threadId: "owner", providerInstanceId: "codex" },
  } as unknown as FwaiJobSummary;
  const tap = () => {
    // The touch of the tap itself comes before it.
    noteAct();
    return jobPlaceNow(job, {
      isListed: () => false,
      read: async () => job,
      hasMovedOn: watchForAct(),
    });
  };
  expect(await tap()).toEqual({ kind: "owner", threadId: "owner" });
  const late = tap();
  noteAct();
  expect(await late).toBeNull();
});
