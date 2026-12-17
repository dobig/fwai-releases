// fwai: what clients of 1.0.21-experimental (built from release/experimental) read from a newer
// cloud: the notification feed and the cloud environment answers must decode for them.
import { describe, expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { FwaiCloudEnvironmentStatus, fwaiCloudEnvironmentStage } from "./cloudEnvironment.ts";
import { FwaiNotificationCenterSnapshot } from "./notificationCenter.ts";
import {
  FWAI_NOTIFICATION_BASE_SUBJECTS,
  FWAI_NOTIFICATION_SUBJECT_TYPES,
} from "./notifications.ts";

const fromWire = <S extends Schema.Top>(schema: S) =>
  Schema.decodeUnknownSync(Schema.toCodecJson(schema) as never) as (value: unknown) => S["Type"];

const DEVICE = "0f8fad5b-d9cb-469f-a165-70867728950e";
const entry = (id: string, subject: { readonly type: string } & Record<string, string | null>) => ({
  id,
  kind: "info",
  at: "2026-12-16T09:00:00.000Z",
  subject,
  deviceId: DEVICE,
  read: false,
});
const conflict = entry("sync-event:e1", {
  type: "sync-conflict-resolved",
  bindingId: "bindingone",
  folder: "app",
  path: "notes.md",
  savedAs: null,
});

const decodeExit = Schema.decodeUnknownSync(
  Schema.toCodecJson(Schema.Exit(FwaiNotificationCenterSnapshot, Schema.Never, Schema.Never)),
);
const decodeStatus = Schema.decodeUnknownSync(FwaiCloudEnvironmentStatus);

describe("notification feed", () => {
  it("drops an item whose subject this client does not know, over the RPC exit codec", () => {
    const wire = {
      cloud: true,
      computers: [],
      items: [entry("x", { type: "a-subject-from-the-future" }), conflict],
    };
    const decoded = decodeExit({ _tag: "Success", value: wire });
    expect(Exit.isSuccess(decoded) && decoded.value.items.map((item) => item.id)).toEqual([
      "sync-event:e1",
    ]);
    expect(fromWire(FwaiNotificationCenterSnapshot)(wire).items).toHaveLength(1);
  });

  it("the base subjects are the ones 1.0.21-experimental decodes, and this build reads them all", () => {
    expect([...FWAI_NOTIFICATION_BASE_SUBJECTS].sort()).toEqual([
      "sync-conflict-resolved",
      "sync-deletions-held",
      "sync-deletions-resolved",
      "sync-error",
      "sync-git-diverged",
    ]);
    for (const subject of FWAI_NOTIFICATION_BASE_SUBJECTS) {
      expect(FWAI_NOTIFICATION_SUBJECT_TYPES).toContain(subject);
    }
    expect(FWAI_NOTIFICATION_SUBJECT_TYPES).toContain("cloud-environment-ready");
  });
});

describe("cloud environment answers", () => {
  // The status and start answer as 1.0.21-experimental declares them (release/experimental).
  const State = Schema.Literals(["none", "starting", "running", "stopped", "error"]);
  const ShippedStatus = Schema.Struct({
    state: State,
    environmentId: Schema.optional(Schema.NullOr(Schema.String)),
    displayName: Schema.optional(Schema.NullOr(Schema.String)),
    bound: Schema.optional(Schema.Boolean),
    message: Schema.optional(Schema.NullOr(Schema.String)),
  });
  const ShippedStart = Schema.Struct({
    state: State,
    pendingDeviceCode: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          userCode: Schema.String,
          expiresAt: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      ),
    ),
  });
  const decodeShippedStatus = Schema.decodeUnknownSync(ShippedStatus);
  const decodeShippedStart = Schema.decodeUnknownSync(ShippedStart);
  const newAnswer = {
    state: "stopped",
    stage: "stopping",
    stageSince: "2026-12-16T09:00:00.000Z",
    displayName: "dobig 的云端环境",
    bound: true,
    environmentId: "env-1",
    detail: null,
    pendingDeviceCode: { userCode: "WXYZ-1234", expiresAt: "2026-12-16T09:10:00.000Z" },
  };

  it("a shipped client reads a new answer and ignores the fields it does not know", () => {
    expect(decodeShippedStatus(newAnswer)).toEqual({
      state: "stopped",
      displayName: "dobig 的云端环境",
      bound: true,
      environmentId: "env-1",
    });
    expect(decodeShippedStart(newAnswer).pendingDeviceCode?.userCode).toBe("WXYZ-1234");
  });

  it("this client reads a stage it does not know as none, and an old answer without one", () => {
    const future = decodeStatus({
      state: "starting",
      stage: "warming-up",
    });
    expect(fwaiCloudEnvironmentStage(future)).toBeNull();
    const old = decodeStatus({ state: "running" });
    expect(fwaiCloudEnvironmentStage(old)).toBeNull();
    expect(
      fwaiCloudEnvironmentStage(
        decodeStatus({
          state: "starting",
          stage: "queued",
        }),
      ),
    ).toBe("queued");
  });
});
