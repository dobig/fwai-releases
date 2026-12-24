import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

/** What a group chat run gets for a call that needs a permission no bot can hold (botNever.ts). */
export const NEVER_FOR_BOTS = "A group chat bot cannot do this";

/** Whether the call failed because the run is not offered the tool at all. */
export const toolNotFound = <A, E, R>(call: Effect.Effect<A, E, R>) =>
  call.pipe(
    Effect.exit,
    Effect.map(
      (exit) => Exit.isFailure(exit) && /Tool '[^']+' not found/u.test(Cause.pretty(exit.cause)),
    ),
  );
