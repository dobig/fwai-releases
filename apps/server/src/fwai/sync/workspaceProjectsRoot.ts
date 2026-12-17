import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { FWAI_SYNC_WORKSPACE_ROOT_ENV } from "./FwaiSyncSnapshots.ts";

/**
 * On a cloud environment new named projects go in the synced workspace (`~/workspace`), so a
 * folder bound to a new cloud project gets cloud history and git pausing like any other there.
 * Elsewhere it is undefined and upstream's `<home>/projects` stays.
 */
export const fwaiNamedProjectsRoot = Config.option(
  Config.NonEmptyString(FWAI_SYNC_WORKSPACE_ROOT_ENV),
).pipe(
  Effect.map(Option.getOrUndefined),
  Effect.orElseSucceed(() => undefined),
);
