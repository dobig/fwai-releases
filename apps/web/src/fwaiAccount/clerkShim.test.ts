import type { FwaiAccountSession, FwaiAccountState } from "@t3tools/client-runtime/account";
import { describe, expect, it, vi } from "vite-plus/test";

const testState = vi.hoisted(() => ({ session: null as FwaiAccountSession | null }));

vi.mock("./session", () => ({ getFwaiAccountSession: () => testState.session }));

import { useClerk } from "./clerkShim";

function fakeSession(state: FwaiAccountState) {
  const removeListener = vi.fn();
  const session = {
    getState: () => state,
    getAccessToken: vi.fn(async () => "gateway-token"),
    addListener: vi.fn(() => removeListener),
  } as unknown as FwaiAccountSession;
  return { session, removeListener };
}

function setup(session: FwaiAccountSession | null) {
  testState.session = session;
  return { [Symbol.dispose]: () => (testState.session = null) };
}

describe("clerkShim useClerk", () => {
  it("has no session while signed out, like Clerk", () => {
    using _setup = setup(fakeSession({ status: "signedOut", error: null }).session);
    expect(useClerk().session).toBeNull();
  });

  it("reads the gateway access token, ignoring Clerk's token options", async () => {
    const { session } = fakeSession({
      status: "signedIn",
      user: { id: "user-1", username: "ada", email: null },
      access: "allowed",
    } as FwaiAccountState);
    using _setup = setup(session);

    await expect(useClerk().session?.getToken({ template: "relay" })).resolves.toBe(
      "gateway-token",
    );
  });

  it("forwards account listeners to the session, and is a no-op without one", () => {
    const { session, removeListener } = fakeSession({ status: "loading" });
    const listener = vi.fn();
    {
      using _setup = setup(session);
      useClerk().addListener(listener)();
      expect(session.addListener).toHaveBeenCalledWith(listener);
      expect(removeListener).toHaveBeenCalledOnce();
    }
    expect(() => useClerk().addListener(listener)()).not.toThrow();
  });
});
