import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import type { DesktopFeatureMessages } from "../undelivered.ts";
import { makeLinkDesktopMessages } from "./linkChannelMessages.ts";
import { LinkInbound } from "./LinkChannelPort.ts";
import { LinkChannelState } from "./LinkChannelState.ts";

// fwai: linked threads on the message channel (`link.*`), registered where `LinkInbound` and its
// shared state are provided (the channel's live layer); elsewhere links keep their envelopes.
// The database is the channel's own, read from the context the types are built in.

export const linkDesktopMessages: Effect.Effect<DesktopFeatureMessages> = Effect.gen(function* () {
  const state = yield* LinkChannelState;
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  if (state === null || Option.isNone(sql)) return { types: [], undelivered: [] };
  const { resume, ...messages } = makeLinkDesktopMessages({
    sql: sql.value,
    state,
    inbound: yield* LinkInbound,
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
