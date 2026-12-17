// fwai: how long a `run_on_local` command outlives a dropped link between the desktop's local
// server and its cloud environment. Both ends use the same value: the desktop keeps the command
// running and buffers its reports, the cloud keeps the agent's tool call waiting, and whichever
// side reconnects within it carries on with the same execution.
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

export const DEFAULT_LINK_GRACE_MS = 60_000;

/** `T3CODE_FWAI_LINK_GRACE_SECONDS` (0 restores ending the command as soon as the link drops). */
export const linkGraceMs = Config.Number("T3CODE_FWAI_LINK_GRACE_SECONDS").pipe(
  Config.map((seconds) => Math.max(0, Math.round(seconds * 1_000))),
  Config.withDefault(DEFAULT_LINK_GRACE_MS),
  Effect.orElseSucceed(() => DEFAULT_LINK_GRACE_MS),
);
