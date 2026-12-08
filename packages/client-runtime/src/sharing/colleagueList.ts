import type * as FwaiGateway from "@t3tools/shared/fwaiGateway";

import {
  isNotOrganizationMemberError,
  type FwaiOrganizationDirectory,
} from "./organizationDirectory.ts";

/** Every colleague in the account's organization; `none` outside one. */
export type ColleagueListState =
  | { readonly status: "loading" }
  | {
      readonly status: "ready";
      readonly members: ReadonlyArray<FwaiGateway.FwaiGatewayOrganizationMember>;
    }
  | { readonly status: "none" }
  | { readonly status: "failed" };

export interface ColleagueListStore {
  readonly get: () => ColleagueListState;
  /** Reads once; `force` reads again. Concurrent loads share one read. */
  readonly load: (options?: { readonly force?: boolean }) => Promise<void>;
  readonly subscribe: (listener: () => void) => () => void;
}

const stores = new WeakMap<FwaiOrganizationDirectory, ColleagueListStore>();

/**
 * The members directory paged through once per account directory and shared by the screens that
 * list colleagues (contacts, new message), so opening them again does not re-read the gateway.
 */
export function colleagueListStore(directory: FwaiOrganizationDirectory): ColleagueListStore {
  const existing = stores.get(directory);
  if (existing !== undefined) return existing;
  let state: ColleagueListState = { status: "loading" };
  let inFlight: Promise<void> | null = null;
  let loaded = false;
  const listeners = new Set<() => void>();
  const set = (next: ColleagueListState) => {
    state = next;
    for (const listener of listeners) listener();
  };
  const store: ColleagueListStore = {
    get: () => state,
    load: (options) => {
      if (inFlight !== null) return inFlight;
      if (loaded && options?.force !== true) return Promise.resolve();
      inFlight = directory.listAllMembers().then(
        (members) => {
          loaded = true;
          inFlight = null;
          set({ status: "ready", members });
        },
        (error: unknown) => {
          inFlight = null;
          if (isNotOrganizationMemberError(error)) {
            loaded = true;
            set({ status: "none" });
            return;
          }
          set({ status: "failed" });
        },
      );
      return inFlight;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  stores.set(directory, store);
  return store;
}
