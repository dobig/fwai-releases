import {
  EnvironmentId,
  FwaiLocalDeviceId,
  type FwaiNotificationCenterSnapshot,
  type FwaiNotificationEntry,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  fwaiNotificationCenterView,
  infoRefs,
  notificationBadgeCount,
  unreadRefs,
} from "./fwaiNotifications.ts";

const windows = FwaiLocalDeviceId.make("0f8fad5b-d9cb-469f-a165-70867728950e");
const local = EnvironmentId.make("mac-local");
const cloud = EnvironmentId.make("cloud");

const entry = (
  id: string,
  kind: "action" | "info",
  at: string,
  read = false,
): FwaiNotificationEntry => ({
  id,
  kind,
  at,
  deviceId: windows,
  read,
  subject: {
    type: "sync-deletions-resolved",
    bindingId: "bindingone",
    folder: "app",
    deletions: 2,
    outcome: "discarded",
  },
});

const snapshot = (
  items: ReadonlyArray<FwaiNotificationEntry>,
  syncing = true,
): FwaiNotificationCenterSnapshot => ({
  cloud: true,
  computers: [
    {
      deviceId: windows,
      name: "windows-exp",
      online: false,
      syncing,
      lastSeenAt: "2026-12-15T09:00:00.000Z",
    },
  ],
  items,
});
const notCloud: FwaiNotificationCenterSnapshot = { cloud: false, computers: [], items: [] };

describe("fwaiNotificationCenterView", () => {
  it("reads the cloud environment among the client's environments, action items first", () => {
    const view = fwaiNotificationCenterView([
      { environmentId: local, snapshot: notCloud },
      {
        environmentId: cloud,
        snapshot: snapshot([
          entry("old", "info", "2026-12-15T08:00:00.000Z"),
          entry("new", "info", "2026-12-15T10:00:00.000Z"),
          entry("hold", "action", "2026-12-15T07:00:00.000Z"),
        ]),
      },
    ]);
    expect(view.environmentId).toBe(cloud);
    expect(view.items.map((item) => item.id)).toEqual(["hold", "new", "old"]);
    expect(view.computers.get(windows)?.online).toBe(false);
    expect(view.empty).toBeNull();
  });

  it("says why it lists nothing", () => {
    expect(fwaiNotificationCenterView([]).empty).toBe("no-cloud-environment");
    expect(
      fwaiNotificationCenterView([
        { environmentId: local, snapshot: notCloud },
        { environmentId: cloud, snapshot: null },
      ]).empty,
    ).toBe("loading");
    expect(fwaiNotificationCenterView([{ environmentId: local, snapshot: notCloud }]).empty).toBe(
      "no-cloud-environment",
    );
    expect(
      fwaiNotificationCenterView([{ environmentId: cloud, snapshot: snapshot([], false) }]).empty,
    ).toBe("no-cloud-sync");
    expect(
      fwaiNotificationCenterView([{ environmentId: cloud, snapshot: snapshot([]) }]).empty,
    ).toBe("nothing");
  });
});

describe("badge and marks", () => {
  const items = [
    entry("hold", "action", "2026-12-15T07:00:00.000Z"),
    entry("read", "info", "2026-12-15T08:00:00.000Z", true),
    entry("unread", "info", "2026-12-15T09:00:00.000Z"),
  ];

  it("counts action items and unread info items", () => {
    expect(notificationBadgeCount(items)).toBe(2);
  });

  it("reads and clears only info items", () => {
    expect(unreadRefs(items).map((ref) => ref.id)).toEqual(["unread"]);
    expect(infoRefs(items).map((ref) => ref.id)).toEqual(["read", "unread"]);
  });
});
