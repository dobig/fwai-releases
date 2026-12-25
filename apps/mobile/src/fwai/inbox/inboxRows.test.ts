import type {
  FwaiLocalDeviceId,
  FwaiNotificationComputer,
  FwaiNotificationEntry,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { inboxComputerOnline, inboxItemKey, inboxSections } from "./inboxRows";

const laptop = "laptop" as FwaiLocalDeviceId;
const desktop = "desktop" as FwaiLocalDeviceId;

function entry(
  id: string,
  kind: FwaiNotificationEntry["kind"],
  at: string,
  deviceId = laptop,
): FwaiNotificationEntry {
  return {
    id,
    kind,
    at,
    deviceId,
    read: false,
    subject: { type: "sync-error", bindingId: "b" as never, folder: "notes", message: null },
  } as FwaiNotificationEntry;
}

describe("inboxSections", () => {
  it("lists what needs the user first, then the rest, each newest first", () => {
    const sections = inboxSections([
      entry("old-info", "info", "2026-12-01T08:00:00.000Z"),
      entry("old-action", "action", "2026-12-01T09:00:00.000Z"),
      entry("new-info", "info", "2026-12-02T08:00:00.000Z"),
      entry("new-action", "action", "2026-12-02T09:00:00.000Z"),
    ]);
    expect(
      sections.map((section) => [section.key, section.headed, section.items.map((i) => i.id)]),
    ).toEqual([
      ["attention", true, ["new-action", "old-action"]],
      ["earlier", true, ["new-info", "old-info"]],
    ]);
  });

  it("heads no section when only one kind is listed", () => {
    expect(inboxSections([entry("a", "info", "2026-12-01T08:00:00.000Z")])).toEqual([
      { key: "earlier", headed: false, items: [expect.objectContaining({ id: "a" })] },
    ]);
    expect(inboxSections([entry("a", "action", "2026-12-01T08:00:00.000Z")])[0]).toMatchObject({
      key: "attention",
      headed: false,
    });
    expect(inboxSections([])).toEqual([]);
  });

  it("keys items by computer and id, since two computers can share an id", () => {
    expect(inboxItemKey(entry("x", "info", "2026-12-01T08:00:00.000Z", laptop))).not.toBe(
      inboxItemKey(entry("x", "info", "2026-12-01T08:00:00.000Z", desktop)),
    );
  });
});

describe("inboxComputerOnline", () => {
  const computer = (deviceId: FwaiLocalDeviceId, online: boolean) =>
    ({
      deviceId,
      name: deviceId,
      online,
      syncing: true,
      lastSeenAt: "2026-12-01T08:00:00.000Z",
    }) satisfies FwaiNotificationComputer;
  const computers = new Map([
    [laptop, computer(laptop, true)],
    [desktop, computer(desktop, false)],
  ]);

  it("lets actions run only while the item's computer is online", () => {
    expect(inboxComputerOnline(computers, entry("a", "action", "", laptop))).toBe(true);
    expect(inboxComputerOnline(computers, entry("a", "action", "", desktop))).toBe(false);
  });

  it("treats a computer the cloud no longer lists as offline", () => {
    expect(
      inboxComputerOnline(computers, entry("a", "action", "", "gone" as FwaiLocalDeviceId)),
    ).toBe(false);
  });
});
