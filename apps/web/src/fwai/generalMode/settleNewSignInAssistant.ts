// One attempt to turn the assistant on for a new sign-in, deciding from what holds at each moment.
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type {
  PersonalAgentEnableAutomaticallyInput,
  PersonalAgentState,
  ServerProvider,
} from "@t3tools/contracts";

import { finishNewSignIn, readNewSignInPending } from "./generalModeSignIn";
import {
  claudeModelSelections,
  foundNoClaude,
  isUnanswered,
  type newSignInAssistantStep,
} from "./newSignInAssistantStep";

interface AssistantEnvironment {
  readonly accountId: string;
  /**
   * False once the sign-in this attempt began for is gone. The same account signing in again has a
   * pending step that looks just like this one, so the attempt then neither acts nor ends it.
   */
  readonly isCurrent: () => boolean;
  /** What the client knows now; the sign-in itself is checked here. */
  readonly readStep: () => ReturnType<typeof newSignInAssistantStep>;
  readonly readProviders: () => ReadonlyArray<ServerProvider>;
  readonly getState: () => Promise<AtomCommandResult<PersonalAgentState, unknown>>;
  readonly enable: (
    input: PersonalAgentEnableAutomaticallyInput,
  ) => Promise<AtomCommandResult<PersonalAgentState, unknown>>;
  /** This attempt turned it on: it was off before. */
  readonly onTurnedOn: (state: PersonalAgentState) => void;
}

/**
 * `over` ends the sign-in's step; the others leave it pending. `unanswered` is worth asking again
 * at any time, `noClaude` only once a Claude changes.
 */
export async function settleNewSignInAssistant(
  environment: AssistantEnvironment,
): Promise<"over" | "unanswered" | "noClaude"> {
  const outcome = await attempt(environment);
  if (!environment.isCurrent()) return "unanswered";
  if (outcome === "over") finishNewSignIn("assistant", environment.accountId);
  return outcome;
}

async function attempt({
  accountId,
  isCurrent,
  readStep,
  readProviders,
  getState,
  enable,
  onTurnedOn,
}: AssistantEnvironment): ReturnType<typeof settleNewSignInAssistant> {
  const stepNow = () => {
    if (!isCurrent()) return "wait";
    return readNewSignInPending("assistant", accountId) ? readStep() : "finish";
  };
  const before = stepNow();
  if (before !== "turnOn") return before === "wait" ? "unanswered" : "over";
  const current = await getState();
  if (isUnanswered(current)) return "unanswered";
  const now = stepNow();
  if (now !== "turnOn") return now === "wait" ? "unanswered" : "over";
  if (current._tag === "Failure") return "over";
  const [first, ...others] = claudeModelSelections(readProviders(), current.value);
  if (first === undefined) return "noClaude";
  const result = await enable({ modelSelections: [first, ...others] });
  if (foundNoClaude(result)) return "noClaude";
  if (result._tag === "Success" && result.value.enabled && !current.value.enabled && isCurrent())
    onTurnedOn(result.value);
  return isUnanswered(result) ? "unanswered" : "over";
}
