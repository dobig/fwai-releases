// fwai: what fwai Bot says when it cannot work itself: one plain sentence and what to do next, in
// place of the error as it came. The error stays in the settings and the logs.
import type { OrchestrationV2ProviderFailureClass, ServerProvider } from "@t3tools/contracts";
import {
  CHATGPT_USAGE_LIMIT_CODE,
  CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
} from "@t3tools/shared/usageLimits";
import { msg } from "gt-i18n";

export type BotTrouble = "signed_out" | "unavailable" | "limit" | "failed" | "not_taken";

export const BOT_TROUBLE = {
  signed_out: {
    text: msg`I'm signed out, so I can't work. Sign in again and I'll carry on.`,
    action: msg({ context: "verb, button" })`Sign in`,
  },
  unavailable: {
    text: msg`I can't get started right now. Something in my settings needs a look.`,
    action: msg`Open settings`,
  },
  limit: {
    text: msg`I've used up my quota for now.`,
    action: msg({ context: "verb, button" })`Try again`,
  },
  failed: {
    text: msg`Something went wrong and I didn't finish.`,
    action: msg({ context: "verb, button" })`Try again`,
  },
  not_taken: {
    text: msg`That didn't go through. Please try again.`,
    action: msg({ context: "verb, button that closes a notice" })`Got it`,
  },
} as const satisfies Record<BotTrouble, unknown>;

/** What the button sends when the turn cannot simply go on. */
export const TRY_AGAIN = msg`That didn't finish. Please try again.`;

/** The phone's own card tells of the limit, by the same rule as the card draws itself. */
export const limitCardShown = ({
  runtime,
  latestRun,
}: {
  readonly runtime:
    | {
        readonly status: string;
        readonly lastErrorClass?: OrchestrationV2ProviderFailureClass | null | undefined;
        readonly lastErrorCode?: string | null | undefined;
      }
    | null
    | undefined;
  readonly latestRun: { readonly runId: string } | null | undefined;
}): boolean =>
  runtime?.status === "failed" &&
  !!latestRun?.runId &&
  (runtime.lastErrorClass === "usage_limit" ||
    runtime.lastErrorCode === CHATGPT_USAGE_LIMIT_CODE ||
    runtime.lastErrorCode === CHATGPT_WORKSPACE_USAGE_LIMIT_CODE);

export function botTrouble(input: {
  readonly provider: Pick<ServerProvider, "status" | "auth"> | null | undefined;
  readonly working: boolean;
  /** The last turn ended with an error, and nothing came after it. */
  readonly failed: boolean;
  readonly errorClass: OrchestrationV2ProviderFailureClass | null | undefined;
  /** A card of its own already tells when the quota is back. */
  readonly limitShown: boolean;
  /** What the user just sent or changed was refused. */
  readonly refused: boolean;
}): BotTrouble | null {
  if (input.working) return null;
  if (input.provider?.auth.status === "unauthenticated") return "signed_out";
  if (input.provider?.status === "error") return "unavailable";
  if (input.refused) return "not_taken";
  if (!input.failed || input.limitShown) return null;
  return input.errorClass === "usage_limit" ? "limit" : "failed";
}
