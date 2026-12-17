import {
  type AuthPairingLink,
  connectDeviceVerificationCode,
  EnvironmentId,
  type FwaiLocalDeviceState,
  FwaiLocalDeviceId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { describe, expect, it } from "@effect/vitest";

import { findPendingConnectRequest, pendingLocalApproval } from "./fwaiLocalDeviceApprover.ts";

const cloud = EnvironmentId.make("env-cloud");
const thumbprint = "Abc123-_xyzThumbprint";

const state = (
  connection: Partial<FwaiLocalDeviceState["connection"]>,
  proofKeyThumbprint: string | null = thumbprint,
): FwaiLocalDeviceState => ({
  device: {
    deviceId: FwaiLocalDeviceId.make("0f8fad5b-d9cb-469f-a165-70867728950e"),
    name: "Ada's MacBook",
    platform: "macos",
    osVersion: "15.2",
    arch: "arm64",
    shell: "zsh",
  },
  status: { enabled: true, syncedFolders: [] },
  connection: {
    status: "disconnected",
    environmentId: cloud,
    reason: "awaiting-device-approval",
    message: null,
    since: "2026-12-14T00:00:00.000Z",
    ...connection,
  },
  proofKeyThumbprint,
  runningExecutions: 0,
});

const link = (id: string, verificationCode?: string): AuthPairingLink => ({
  id,
  scopes: [],
  subject: "cloud-connect",
  createdAt: DateTime.makeUnsafe(0),
  expiresAt: DateTime.makeUnsafe(0),
  ...(verificationCode ? { connectDeviceRequest: { verificationCode } } : {}),
});

describe("local device approver", () => {
  it("asks for approval only while the local server waits for it", () => {
    expect(pendingLocalApproval(state({}))).toEqual(
      Option.some({
        environmentId: cloud,
        verificationCode: connectDeviceVerificationCode(thumbprint),
      }),
    );
    expect(Option.isNone(pendingLocalApproval(state({ reason: "network" })))).toBe(true);
    expect(Option.isNone(pendingLocalApproval(state({ environmentId: null })))).toBe(true);
    expect(Option.isNone(pendingLocalApproval(state({}, null)))).toBe(true);
  });

  it("approves the request showing this key's code and no other", () => {
    const code = connectDeviceVerificationCode(thumbprint);
    const snapshot = {
      pairingLinks: [link("plain"), link("other-device", "ZZZZ-ZZZZ"), link("ours", code)],
      clientSessions: [],
    };
    expect(findPendingConnectRequest(snapshot, code)).toBe("ours");
    expect(
      findPendingConnectRequest(
        { ...snapshot, pairingLinks: snapshot.pairingLinks.slice(0, 2) },
        code,
      ),
    ).toBeNull();
  });
});
