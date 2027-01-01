import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import { adoptOlderLeaves } from "../../../link/LinkOlderLeaves.ts";
import * as LinkStore from "../../../link/LinkStore.ts";
import { DesktopMessageHandlerError } from "../RelayMessageTypes.ts";
import type { DesktopFeatureMessages } from "../undelivered.ts";
import { makeLinkDesktopMessages } from "./linkChannelMessages.ts";
import { LinkInbound } from "./LinkChannelPort.ts";
import { LinkChannelState } from "./LinkChannelState.ts";

// fwai: linked threads on the message channel (`link.*`), registered where `LinkInbound` and its
// shared state are provided (the channel's live layer); elsewhere links keep their envelopes.
// The database is the channel's own, read from the context the types are built in.

/**
 * Keeps the leaves an older build queued, until it has worked once: as the types register, before
 * the channel's first sync, and in each refusal of a leave while it has not (a failure there rolls
 * the refusal back, so the row is never dropped unkept).
 */
const makeKeepOlderLeaves = Effect.fn("LinkChannel.makeKeepOlderLeaves")(function* (
  sql: SqlClient.SqlClient,
) {
  const environment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  // The link world's commit points wrap the store its channel sees; the server has none here.
  const inContext = yield* Effect.serviceOption(LinkStore.LinkStore);
  if (Option.isNone(environment)) return Effect.void;
  const adopt = Effect.gen(function* () {
    const environmentId = yield* environment.value.getEnvironmentId;
    const keep = (store: LinkStore.LinkStore["Service"]) =>
      adoptOlderLeaves({ store, environmentId });
    yield* Option.isSome(inContext)
      ? keep(inContext.value)
      : LinkStore.LinkStore.use(keep).pipe(
          Effect.provide(LinkStore.layer),
          Effect.provideService(SqlClient.SqlClient, sql),
        );
  });
  let kept = false;
  return Effect.suspend(() =>
    kept
      ? Effect.void
      : adopt.pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              kept = true;
            }),
          ),
          Effect.mapError((cause) => new DesktopMessageHandlerError({ cause })),
        ),
  );
});

export const linkDesktopMessages: Effect.Effect<DesktopFeatureMessages> = Effect.gen(function* () {
  const state = yield* LinkChannelState;
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  if (state === null || Option.isNone(sql)) return { types: [], undelivered: [] };
  const keepOlderLeaves = yield* makeKeepOlderLeaves(sql.value);
  yield* keepOlderLeaves.pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not keep the leaves an older build queued before the first sync", {
        cause,
      }),
    ),
  );
  const { resume, ...messages } = makeLinkDesktopMessages({
    sql: sql.value,
    state,
    inbound: yield* LinkInbound,
    keepOlderLeaves,
  });
  yield* state.later(
    resume.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not resume moving linked tasks", { cause }),
      ),
    ),
  );
  return messages;
});
