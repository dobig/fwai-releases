import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type FwaiSyncBindingStatus,
  type FwaiSyncBindingView,
  type FwaiSyncEvent,
  FwaiSyncRpcError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import type * as FwaiLocalDevice from "../localDevice/FwaiLocalDevice.ts";
import {
  deviceReport,
  reportNotificationsToCloud,
  runAction,
  type ReporterSync,
} from "./notificationReporter.ts";

const AT = "2026-12-15T10:00:00.000Z";
const cloud = EnvironmentId.make("cloud-env");
const otherCloud = EnvironmentId.make("other-account-env");

const view = (
  id: string,
  environmentId: EnvironmentId,
  status: Partial<FwaiSyncBindingStatus> = {},
): FwaiSyncBindingView => ({
  binding: {
    id,
    localPath: `C:\\Users\\me\\${id}`,
    environmentId,
    remotePath: `/workspace/${id}`,
    ignores: [],
    uploadLimitBytesPerSecond: null,
    paused: false,
    createdAt: AT,
    initialSyncedAt: AT,
  },
  status: {
    bindingId: id,
    state: "paused",
    engineStatus: null,
    localConnected: true,
    cloudConnected: true,
    pendingFiles: 0,
    initialUpload: null,
    conflicts: [],
    problems: [],
    lastError: null,
    successfulCycles: 1,
    updatedAt: AT,
    hold: { reason: "deletions", pending: { deletions: 40, total: 60, sample: [], since: AT } },
    ...status,
  },
});

const event = (id: string, bindingId: string, at: string): FwaiSyncEvent => ({
  id,
  bindingId,
  at,
  type: "deletions-discarded",
  deletions: 3,
});

describe("deviceReport", () => {
  it("reports only the folders synced with the cloud environment it is linked to", () => {
    const report = deviceReport({
      environmentId: cloud,
      views: [view("bindingone", cloud), view("bindingtwo", otherCloud)],
      events: [event("e1", "bindingone", AT), event("e2", "bindingtwo", AT)],
      name: "windows-exp",
    });
    expect(report.name).toBe("windows-exp");
    expect(report.syncing).toBe(true);
    expect(
      report.actions.map((item) => ("bindingId" in item.subject ? item.subject.bindingId : null)),
    ).toEqual(["bindingone"]);
    expect(report.info.map((item) => item.id)).toEqual(["sync-event:e1"]);
  });

  it("says when nothing syncs with the environment, and sends info newest first", () => {
    expect(deviceReport({ environmentId: cloud, views: [], events: [], name: undefined })).toEqual({
      syncing: false,
      actions: [],
      info: [],
    });
    const report = deviceReport({
      environmentId: cloud,
      views: [view("bindingone", cloud, { hold: null, state: "synced" })],
      events: [
        event("old", "bindingone", "2026-12-15T09:00:00.000Z"),
        event("new", "bindingone", "2026-12-15T11:00:00.000Z"),
      ],
      name: undefined,
    });
    expect(report.actions).toEqual([]);
    expect(report.info.map((item) => item.id)).toEqual(["sync-event:new", "sync-event:old"]);
  });
});

describe("runAction", () => {
  const sync = (calls: Array<string>): ReporterSync => ({
    snapshot: Effect.succeed({
      availability: { available: true },
      bindings: [view("bindingone", cloud), view("bindingtwo", otherCloud)],
      accountEnvironmentId: cloud,
    }),
    updates: Stream.empty,
    listEvents: () => Effect.succeed([]),
    confirmDeletions: (bindingId) => Effect.sync(() => void calls.push(`confirm:${bindingId}`)),
    discardDeletions: () => Effect.fail(new FwaiSyncRpcError({ message: "Cloud is unreachable." })),
  });

  it.effect("runs the same local sync command the desktop's own buttons run", () =>
    Effect.gen(function* () {
      const calls: Array<string> = [];
      expect(yield* runAction(sync(calls), cloud, "confirmDeletions", "bindingone")).toBeNull();
      expect(calls).toEqual(["confirm:bindingone"]);
      expect(yield* runAction(sync(calls), cloud, "discardDeletions", "bindingone")).toBe(
        "Cloud is unreachable.",
      );
    }),
  );

  it.effect("refuses a folder that syncs with another environment", () =>
    Effect.gen(function* () {
      const calls: Array<string> = [];
      expect(yield* runAction(sync(calls), cloud, "confirmDeletions", "bindingtwo")).toMatch(
        /no longer syncs/,
      );
      expect(calls).toEqual([]);
    }),
  );
});

describe("reportNotificationsToCloud", () => {
  it.effect("reports once the cloud is ready and answers the actions it forwards", () =>
    Effect.gen(function* () {
      const deviceId =
        "0f8fad5b-d9cb-469f-a165-70867728950e" as FwaiLocalDevice.FwaiCloudLinkHandle["deviceId"];
      const down = yield* Queue.unbounded<
        | { readonly type: "ready" }
        | {
            readonly type: "act";
            readonly requestId: string;
            readonly action: "confirmDeletions";
            readonly bindingId: string;
          }
      >();
      const up = yield* Queue.unbounded<string>();
      const client = {
        "fwai.notifications.serve": (input: { readonly device: { readonly name: string } }) =>
          Stream.fromEffect(Queue.offer(up, `serve:${input.device.name}`)).pipe(
            Stream.flatMap(() => Stream.fromQueue(down)),
          ),
        "fwai.notifications.report": (report: { readonly actions: ReadonlyArray<unknown> }) =>
          Queue.offer(up, `report:${report.actions.length}`),
        "fwai.notifications.answer": (answer: { readonly error: string | null }) =>
          Queue.offer(up, `answer:${answer.error}`),
      };
      const link = {
        environmentId: cloud,
        deviceId,
        client,
      } as unknown as FwaiLocalDevice.FwaiCloudLinkHandle;
      const device = {
        state: Effect.succeed({ device: { deviceId, name: "windows-exp" } }),
        changes: Stream.never,
        links: Stream.concat(Stream.make(link), Stream.never),
      } as unknown as FwaiLocalDevice.FwaiLocalDevice["Service"];
      const calls: Array<string> = [];
      yield* reportNotificationsToCloud(device, {
        snapshot: Effect.succeed({
          availability: { available: true },
          bindings: [view("bindingone", cloud)],
          accountEnvironmentId: cloud,
        }),
        updates: Stream.never,
        listEvents: () => Effect.succeed([]),
        confirmDeletions: (bindingId) => Effect.sync(() => void calls.push(bindingId)),
        discardDeletions: () => Effect.void,
      });

      expect(yield* Queue.take(up)).toBe("serve:windows-exp");
      yield* Queue.offer(down, { type: "ready" });
      expect(yield* Queue.take(up)).toBe("report:1");
      yield* Queue.offer(down, {
        type: "act",
        requestId: "r1",
        action: "confirmDeletions",
        bindingId: "bindingone",
      });
      expect(yield* Queue.take(up)).toBe("answer:null");
      expect(calls).toEqual(["bindingone"]);
    }).pipe(Effect.scoped),
  );
});
