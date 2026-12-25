import { describe, expect, it } from "@effect/vitest";
import type { SecureStoreOptions } from "expo-secure-store";

import { fwaiSecureStore, type FwaiSecureStoreApi } from "./fwaiSecureStore";

const AFTER_FIRST_UNLOCK = 0;
const WHEN_UNLOCKED = 5;

interface Item {
  readonly value: string;
  readonly accessible: number;
}

// Mirrors expo-secure-store 58 on iOS: the Keychain query has no accessibility, and a
// set on an existing item updates its accessibility only when one is passed.
function fakeKeychain(initial: Record<string, Item> = {}) {
  const items = new Map(Object.entries(initial));
  const calls: string[] = [];
  let locked = false;
  let failNextSet = false;
  const api: FwaiSecureStoreApi = {
    AFTER_FIRST_UNLOCK,
    getItemAsync: async (key: string, options?: SecureStoreOptions) => {
      calls.push(`get ${key} ${options?.keychainAccessible}`);
      const item = items.get(key);
      if (item === undefined) return null;
      if (locked && item.accessible === WHEN_UNLOCKED) throw new Error("interaction not allowed");
      return item.value;
    },
    setItemAsync: async (key: string, value: string, options?: SecureStoreOptions) => {
      calls.push(`set ${key}=${value} ${options?.keychainAccessible}`);
      if (failNextSet) {
        failNextSet = false;
        throw new Error("set failed");
      }
      const existing = items.get(key);
      if (locked && existing?.accessible === WHEN_UNLOCKED) {
        throw new Error("interaction not allowed");
      }
      items.set(key, {
        value,
        accessible: options?.keychainAccessible ?? existing?.accessible ?? WHEN_UNLOCKED,
      });
    },
    deleteItemAsync: async (key: string, options?: SecureStoreOptions) => {
      calls.push(`delete ${key} ${options?.keychainAccessible}`);
      items.delete(key);
    },
  };
  return {
    api,
    items,
    calls,
    lock: () => {
      locked = true;
    },
    failNextSet: () => {
      failNextSet = true;
    },
  };
}

describe("fwaiSecureStore", () => {
  it("writes new items with AFTER_FIRST_UNLOCK so they stay writable while locked", async () => {
    const keychain = fakeKeychain();
    const store = fwaiSecureStore(keychain.api, "ios");
    await store.setItemAsync("catalog", "v1");
    keychain.lock();
    await store.setItemAsync("catalog", "v2");
    expect(keychain.items.get("catalog")).toEqual({ value: "v2", accessible: AFTER_FIRST_UNLOCK });
  });

  it("migrates an item an older build saved as WHEN_UNLOCKED on its first read", async () => {
    const keychain = fakeKeychain({ catalog: { value: "v1", accessible: WHEN_UNLOCKED } });
    const store = fwaiSecureStore(keychain.api, "ios");
    expect(await store.getItemAsync("catalog")).toBe("v1");
    expect(keychain.items.get("catalog")).toEqual({ value: "v1", accessible: AFTER_FIRST_UNLOCK });

    keychain.lock();
    await store.setItemAsync("catalog", "v2");
    expect(keychain.items.get("catalog")?.value).toBe("v2");
  });

  it("rewrites each key once per launch, not on every read", async () => {
    const keychain = fakeKeychain({ catalog: { value: "v1", accessible: WHEN_UNLOCKED } });
    const store = fwaiSecureStore(keychain.api, "ios");
    await store.getItemAsync("catalog");
    await store.getItemAsync("catalog");
    await store.getItemAsync("missing");
    expect(keychain.calls).toEqual([
      `get catalog ${AFTER_FIRST_UNLOCK}`,
      `set catalog=v1 ${AFTER_FIRST_UNLOCK}`,
      `get catalog ${AFTER_FIRST_UNLOCK}`,
      `get missing ${AFTER_FIRST_UNLOCK}`,
    ]);
  });

  it("keeps the value read when the migration write fails, and retries on the next read", async () => {
    const keychain = fakeKeychain({ catalog: { value: "v1", accessible: WHEN_UNLOCKED } });
    const store = fwaiSecureStore(keychain.api, "ios");
    keychain.failNextSet();
    expect(await store.getItemAsync("catalog")).toBe("v1");
    expect(keychain.items.get("catalog")?.accessible).toBe(WHEN_UNLOCKED);
    expect(await store.getItemAsync("catalog")).toBe("v1");
    expect(keychain.items.get("catalog")?.accessible).toBe(AFTER_FIRST_UNLOCK);
  });

  it("never lets a migration rewrite overwrite a newer write", async () => {
    const keychain = fakeKeychain({ catalog: { value: "v1", accessible: WHEN_UNLOCKED } });
    const store = fwaiSecureStore(keychain.api, "ios");
    const [read] = await Promise.all([
      store.getItemAsync("catalog"),
      store.setItemAsync("catalog", "v2"),
    ]);
    expect(read).toBe("v1");
    expect(keychain.items.get("catalog")?.value).toBe("v2");
  });

  it("deletes the item and rewrites a key saved again after deletion", async () => {
    const keychain = fakeKeychain({ catalog: { value: "v1", accessible: WHEN_UNLOCKED } });
    const store = fwaiSecureStore(keychain.api, "ios");
    await store.getItemAsync("catalog");
    await store.deleteItemAsync("catalog");
    expect(keychain.items.has("catalog")).toBe(false);
    expect(await store.getItemAsync("catalog")).toBeNull();
  });

  it("leaves Android's store untouched", () => {
    const keychain = fakeKeychain();
    expect(fwaiSecureStore(keychain.api, "android")).toBe(keychain.api);
  });
});
