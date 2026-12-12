// fwai: which threads were group AIs' the last time an environment answered, kept per account in
// synchronous storage so the first frame after a start already files them. Thread ids only;
// cleared when the account signs out or changes and when its messages switch is off.
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";

import type { FwaiAccountSession } from "../account/fwaiAccountSession.ts";
import type { ChatPreferencesStorage } from "../relay/chat.ts";

/** A group AI state reduced to its thread ids, as filing needs them. */
export interface GroupBotThreadIds {
  readonly live: ReadonlyArray<string>;
  readonly retired: ReadonlyArray<string>;
}

const GroupBotMemoryRecord = Schema.Struct({
  accountId: Schema.String,
  environments: Schema.Record(
    Schema.String,
    Schema.Struct({ live: Schema.Array(Schema.String), retired: Schema.Array(Schema.String) }),
  ),
});
type GroupBotMemoryRecord = typeof GroupBotMemoryRecord.Type;
const RecordJson = Schema.fromJsonString(GroupBotMemoryRecord);
const decodeRecord = Schema.decodeUnknownOption(RecordJson);
const encodeRecord = Schema.encodeSync(RecordJson);

export const GROUP_BOT_MEMORY_KEY = "fwai.chat.groupBots";

export interface GroupBotMemory {
  /** The stored record (read once), whichever account it belongs to. */
  readonly load: () => GroupBotMemoryRecord | null;
  readonly remember: (
    accountId: string,
    environmentId: EnvironmentId,
    ids: GroupBotThreadIds,
  ) => void;
  readonly clear: () => void;
}

export function createGroupBotMemory(storage: ChatPreferencesStorage): GroupBotMemory {
  let record: GroupBotMemoryRecord | null | undefined;
  const save = (next: GroupBotMemoryRecord | null) => {
    record = next;
    try {
      storage.setItem(GROUP_BOT_MEMORY_KEY, next === null ? "" : encodeRecord(next));
    } catch {
      // A full or blocked store only costs the first frame's filing.
    }
  };
  const load = () => {
    if (record !== undefined) return record;
    let raw: string | null = null;
    try {
      raw = storage.getItem(GROUP_BOT_MEMORY_KEY);
    } catch {
      raw = null;
    }
    record = raw === null || raw === "" ? null : Option.getOrNull(decodeRecord(raw));
    return record;
  };
  return {
    load,
    remember: (accountId, environmentId, ids) => {
      const current = load();
      const previous = current?.accountId === accountId ? current.environments : {};
      const before = previous[environmentId];
      if (
        before !== undefined &&
        before.live.join(",") === ids.live.join(",") &&
        before.retired.join(",") === ids.retired.join(",")
      ) {
        return;
      }
      save({
        accountId,
        environments: {
          ...previous,
          [environmentId]: { live: [...ids.live], retired: [...ids.retired] },
        },
      });
    },
    clear: () => {
      if (load() !== null) save(null);
    },
  };
}

function accountIdOf(session: FwaiAccountSession | null): string | null | undefined {
  const state = session?.getState();
  if (state === undefined) return null;
  if (state.status === "loading") return undefined;
  return state.status === "signedIn" ? state.user.id : null;
}

/** Clears `memory` when `session` signs out or another account signs in. */
export function forgetOnAccountChange(
  session: FwaiAccountSession | null,
  memory: GroupBotMemory,
): void {
  if (session === null) return;
  session.subscribe(() => {
    const account = accountIdOf(session);
    if (account === undefined) return;
    if (account === null || memory.load()?.accountId !== account) memory.clear();
  });
}

/**
 * The signed-in account: undefined while the stored session loads (the app is not shown yet),
 * null when signed out or without account features.
 */
export function createFwaiAccountIdAtom(
  session: () => FwaiAccountSession | null,
): Atom.Atom<string | null | undefined> {
  const read = () => accountIdOf(session());
  return Atom.make((get) => {
    const current = session();
    if (current !== null) get.addFinalizer(current.subscribe(() => get.setSelf(read())));
    return read();
  }).pipe(Atom.keepAlive, Atom.withLabel("fwai-account-id"));
}
