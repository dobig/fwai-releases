import type { KeychainAccessibilityConstant, SecureStoreOptions } from "expo-secure-store";

export interface FwaiSecureStoreApi {
  readonly AFTER_FIRST_UNLOCK: KeychainAccessibilityConstant;
  readonly getItemAsync: (key: string, options?: SecureStoreOptions) => Promise<string | null>;
  readonly setItemAsync: (
    key: string,
    value: string,
    options?: SecureStoreOptions,
  ) => Promise<void>;
  readonly deleteItemAsync: (key: string, options?: SecureStoreOptions) => Promise<void>;
}

export type FwaiSecureStore = Pick<
  FwaiSecureStoreApi,
  "getItemAsync" | "setItemAsync" | "deleteItemAsync"
>;

/**
 * iOS: AFTER_FIRST_UNLOCK so writes succeed while locked. expo-secure-store's query
 * ignores accessibility and a set updates it, so an older WHEN_UNLOCKED item is
 * rewritten on its first read per launch; serial ops keep that from clobbering a newer value.
 */
export function fwaiSecureStore(
  api: FwaiSecureStoreApi,
  platform: string | undefined,
): FwaiSecureStore {
  if (platform !== "ios") return api;

  const options: SecureStoreOptions = { keychainAccessible: api.AFTER_FIRST_UNLOCK };
  const migrated = new Set<string>();
  let tail: Promise<unknown> = Promise.resolve();
  const serially = <A>(operation: () => Promise<A>): Promise<A> => {
    const result = tail.then(operation);
    tail = result.catch(() => undefined);
    return result;
  };

  return {
    getItemAsync: (key) =>
      serially(async () => {
        const value = await api.getItemAsync(key, options);
        if (value !== null && !migrated.has(key)) {
          await api.setItemAsync(key, value, options).then(
            () => migrated.add(key),
            () => undefined,
          );
        }
        return value;
      }),
    setItemAsync: (key, value) =>
      serially(async () => {
        await api.setItemAsync(key, value, options);
        migrated.add(key);
      }),
    deleteItemAsync: (key) =>
      serially(async () => {
        await api.deleteItemAsync(key, options);
        migrated.delete(key);
      }),
  };
}
