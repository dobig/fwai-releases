// fwai: the mark the run-mode gate (modeGate.ts) leaves on a call it let through, unasked or by the
// owner's card, so a declaration that once demanded full access leaves the mode to the gate.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as LinkOrigin from "../linkOrigin.ts";
import type { Caller } from "../threadAccess.ts";

export class ModeCleared extends Context.Service<ModeCleared, { readonly confirmed: boolean }>()(
  "t3/mcp/fwai/modeCleared",
) {}

/**
 * `McpToolAccess.writesEnvironment`'s full-access check, skipped only where the owner approved the
 * call's card at the gate (below full access: the permissions design decision record). A call the
 * gate let through unasked keeps the check; a caller fenced by a link keeps the link's own limit.
 */
export const unlessModeCleared =
  (caller: Caller) =>
  <A, E, R>(fullAccess: Effect.Effect<A, E, R>) =>
    Effect.serviceOption(ModeCleared).pipe(
      Effect.flatMap((cleared) =>
        Option.isSome(cleared) &&
        cleared.value.confirmed &&
        LinkOrigin.fencingLinkOrigin(caller) === undefined
          ? Effect.void
          : Effect.asVoid(fullAccess),
      ),
    );

/** linkOrigin's check, as `writesEnvironment` makes it: skipped where `unlessModeCleared` says. */
export const assertFullAccessNamingLink = (caller: Caller, message: string, what: string) =>
  unlessModeCleared(caller)(LinkOrigin.assertFullAccessNamingLink(caller, message, what));

/** Set around a `request_secret` for an entry the owner allowed a colleague's work (agentWorkGate.ts). */
export class WorkVaultGranted extends Context.Reference<boolean>("t3/mcp/fwai/WorkVaultGranted", {
  defaultValue: () => false,
}) {}
