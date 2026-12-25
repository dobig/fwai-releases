import { describe, expect, it } from "@effect/vitest";

import { fwaiSecureStorageCause } from "./fwaiSecureStorageCause";

describe("fwaiSecureStorageCause", () => {
  it("names expo-secure-store's native code and Keychain reason", () => {
    const keychainError = Object.assign(
      new Error(
        "Calling the 'setValueWithKeyAsync' function has failed\n→ Caused by: User interaction is not allowed.",
      ),
      { code: "ERR_KEY_CHAIN" },
    );
    expect(fwaiSecureStorageCause(keychainError)).toBe(
      " ERR_KEY_CHAIN: Calling the 'setValueWithKeyAsync' function has failed → Caused by: User interaction is not allowed.",
    );
  });

  it("adds nothing without a cause", () => {
    expect(fwaiSecureStorageCause(undefined)).toBe("");
    expect(fwaiSecureStorageCause(new Error(""))).toBe("");
  });

  it("keeps a non-Error cause", () => {
    expect(fwaiSecureStorageCause("errSecInteractionNotAllowed")).toBe(
      " errSecInteractionNotAllowed",
    );
  });
});
