import { describe, expect, it } from "vite-plus/test";

import { fwaiAccountGate } from "./fwaiAccountGateState";

const user = { id: "user_1", username: "ada", email: null };

describe("fwaiAccountGate", () => {
  it("leaves builds without cloud config open", () => {
    expect(fwaiAccountGate(null)).toBe("open");
  });

  it("asks for sign-in through both steps", () => {
    expect(fwaiAccountGate({ status: "signedOut", error: null })).toBe("signIn");
    expect(
      fwaiAccountGate({
        status: "codeRequired",
        emailHint: "a***@x.test",
        codeSent: true,
        error: null,
      }),
    ).toBe("signIn");
  });

  it("locks out only a definite denial", () => {
    expect(fwaiAccountGate({ status: "signedIn", user, access: "denied" })).toBe(
      "subscriptionRequired",
    );
    for (const access of ["checking", "allowed", "unverified"] as const) {
      expect(fwaiAccountGate({ status: "signedIn", user, access }), access).toBe("open");
    }
  });
});
