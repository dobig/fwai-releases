import type { FwaiSyncHeldBinding } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { SyncHoldReports } from "./syncHolds.ts";

const hold = (bindingId: string, since = "2026-12-15T10:00:00.000Z"): FwaiSyncHeldBinding => ({
  bindingId,
  name: "fwai-sync-test",
  deletions: 40,
  since,
});

describe("SyncHoldReports", () => {
  it("notifies a hold once, however often it is reported", () => {
    const reports = new SyncHoldReports();
    expect(reports.report("local", [hold("a")]).fresh).toHaveLength(1);
    expect(reports.report("local", [hold("a")])).toEqual({ changed: false, fresh: [] });
    // A backend restart clears and then reports the same hold.
    expect(reports.report("local", [])).toEqual({ changed: true, fresh: [] });
    expect(reports.report("local", [hold("a")])).toEqual({ changed: true, fresh: [] });
  });

  it("notifies a new batch on the same binding again", () => {
    const reports = new SyncHoldReports();
    reports.report("local", [hold("a")]);
    const next = reports.report("local", [hold("a", "2026-12-15T11:00:00.000Z")]);
    expect(next.fresh.map((held) => held.since)).toEqual(["2026-12-15T11:00:00.000Z"]);
  });

  it("keeps each backend's holds apart", () => {
    const reports = new SyncHoldReports();
    reports.report("local", [hold("a")]);
    reports.report("wsl", [hold("b")]);
    reports.report("local", []);
    expect(reports.current().map((held) => held.bindingId)).toEqual(["b"]);
  });
});
