import { describe, expect, it, vi } from "vite-plus/test";

import { flipFwaiGateway, fwaiGatewaySwitchView, switchFwaiGateway } from "./fwaiGatewaySwitch";

const connected = { status: "connected", username: "zr" } as const;
const pending = {
  status: "pending",
  userCode: "ABCD-EFGH",
  verificationUrl: "https://example.test/device",
  expiresAt: "2026-12-16T00:10:00.000Z",
} as const;

describe("fwaiGatewaySwitchView", () => {
  it("is not On when the setting is on but the server holds no gateway session", () => {
    expect(
      fwaiGatewaySwitchView({ enabled: true, state: { status: "signed-out" }, flipping: null }),
    ).toEqual({ on: false, pending: false, reconnect: true });
    expect(
      fwaiGatewaySwitchView({
        enabled: true,
        state: { status: "error", message: "The fwai Gateway sign-in expired." },
        flipping: null,
      }).on,
    ).toBe(false);
  });

  it("is On with a session, and trusts the setting until the server state arrives", () => {
    expect(fwaiGatewaySwitchView({ enabled: true, state: connected, flipping: null }).on).toBe(
      true,
    );
    expect(fwaiGatewaySwitchView({ enabled: true, state: null, flipping: null }).on).toBe(true);
    expect(fwaiGatewaySwitchView({ enabled: false, state: null, flipping: null }).on).toBe(false);
  });

  it("shows a sign-in still running on the server as pending", () => {
    expect(fwaiGatewaySwitchView({ enabled: false, state: pending, flipping: null })).toEqual({
      on: true,
      pending: true,
      reconnect: false,
    });
  });

  it("shows the target position while a flip runs", () => {
    expect(fwaiGatewaySwitchView({ enabled: true, state: connected, flipping: "off" })).toEqual({
      on: false,
      pending: true,
      reconnect: false,
    });
  });
});

describe("switchFwaiGateway", () => {
  const base = () => ({
    connect: vi.fn(async () => ({ _tag: "Success" as const, value: { userCode: "ABCD-EFGH" } })),
    disconnect: vi.fn(async () => ({ _tag: "Success" })),
    approve: vi.fn(async () => undefined),
    updateSettings: vi.fn(),
  });

  it("leaves turning routing on to the server once its sign-in has a token", async () => {
    const input = base();
    expect(await switchFwaiGateway({ ...input, next: true, connected: false })).toBeNull();
    expect(input.approve).toHaveBeenCalledWith("ABCD-EFGH");
    expect(input.updateSettings).not.toHaveBeenCalled();
  });

  it("cancels the server's sign-in and reports the error when approving fails", async () => {
    const input = base();
    input.approve.mockRejectedValueOnce(new Error("Could not approve this sign-in."));
    expect(await switchFwaiGateway({ ...input, next: true, connected: false })).toBe(
      "Could not approve this sign-in.",
    );
    expect(input.disconnect).toHaveBeenCalledOnce();
    expect(input.updateSettings).not.toHaveBeenCalledWith({ fwaiGatewayEnabled: true });
  });

  it("reports a sign-in that could not start without touching the setting", async () => {
    const input = base();
    input.connect.mockResolvedValueOnce({ _tag: "Failure" } as never);
    expect(await switchFwaiGateway({ ...input, next: true, connected: false })).toMatch(
      /Could not start/,
    );
    expect(input.updateSettings).not.toHaveBeenCalled();
  });

  it("turns routing on directly when the server already has a session", async () => {
    const input = base();
    await switchFwaiGateway({ ...input, next: true, connected: true });
    expect(input.connect).not.toHaveBeenCalled();
    expect(input.updateSettings).toHaveBeenCalledWith({ fwaiGatewayEnabled: true });
  });
});

describe("flipFwaiGateway", () => {
  it("ignores a flip asked for while another runs on the same environment", async () => {
    let finish = () => {};
    const first = flipFwaiGateway(
      "env-1",
      "on",
      () =>
        new Promise<string | null>((resolve) => {
          finish = () => resolve(null);
        }),
    );
    const run = vi.fn(async () => null);
    expect(await flipFwaiGateway("env-1", "on", run)).toEqual({ ran: false });
    expect(run).not.toHaveBeenCalled();
    finish();
    expect(await first).toEqual({ ran: true, error: null });
    expect(await flipFwaiGateway("env-1", "on", run)).toEqual({ ran: true, error: null });
  });
});
