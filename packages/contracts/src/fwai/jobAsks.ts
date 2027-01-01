// fwai: what the threads below fwai Bot's window wait on the user for, shown in each thread above the
// one that asks (dobig/fwai_code#1095). One entry is the asker's own request, never a copy: it is
// answered there, with that thread's id. No value the user fills in is ever part of it.
import * as Schema from "effect/Schema";

import { ThreadId } from "../baseSchemas.ts";
import { OrchestrationV2TurnItemJson } from "../orchestrationV2.ts";
import { FwaiConfirmCard } from "./confirmCards.ts";
import { FwaiJobId } from "./jobs.ts";

/**
 * How a request ended. `saved`: the user filled it in. `expired`: nobody answered in
 * time. `closed`: cancelled, or whoever asked has stopped.
 */
export const FwaiJobAskOutcome = Schema.Literals([
  "saved",
  "answered",
  "approved",
  "declined",
  "expired",
  "closed",
]);
export type FwaiJobAskOutcome = typeof FwaiJobAskOutcome.Type;

export const FwaiJobAsk = Schema.Struct({
  /** The request's own id: a turn item's, a runtime request's or a confirm card's. */
  id: Schema.String,
  /** The thread that asks, and that gets the answer. */
  threadId: ThreadId,
  title: Schema.String,
  /** The task of the window it works under; absent when it is that task itself. */
  task: Schema.optional(Schema.String),
  /** Every thread above it, nearest first, up to the window; also those that are gone. */
  above: Schema.Array(ThreadId),
  job: Schema.optional(FwaiJobId),
  since: Schema.Number,
  what: Schema.Union([
    /** The card of `request_secret`, as its own thread has it. */
    Schema.Struct({ kind: Schema.Literal("secret"), item: OrchestrationV2TurnItemJson }),
    /** Read from the asking thread, by `id`. */
    Schema.Struct({ kind: Schema.Literal("approval") }),
    Schema.Struct({ kind: Schema.Literal("question") }),
    Schema.Struct({ kind: Schema.Literal("confirm"), card: FwaiConfirmCard }),
  ]),
  /** Kept for a moment after it ended, for whoever answers it at the same time. */
  ended: Schema.optional(Schema.Struct({ as: FwaiJobAskOutcome, at: Schema.Number })),
});
export type FwaiJobAsk = typeof FwaiJobAsk.Type;

/** All of them, at first, after each reconnect and on every change. */
export const FwaiJobAsks = Schema.Struct({
  asks: Schema.Array(FwaiJobAsk),
  /** Threads that ask and get no line: their job is put aside, or an agent above is still to answer. */
  aside: Schema.optional(Schema.Array(ThreadId)),
});
export type FwaiJobAsks = typeof FwaiJobAsks.Type;
