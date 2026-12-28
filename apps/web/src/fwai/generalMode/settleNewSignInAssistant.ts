// One attempt to turn fwai Bot on by itself, deciding from what holds at each moment.
import {
  type askOtherComputers,
  wasFwaiBotOn,
} from "@t3tools/client-runtime/fwai/guides/fwaiBotComputers";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type {
  PersonalAgentEnableAutomaticallyInput,
  PersonalAgentState,
  ServerProvider,
} from "@t3tools/contracts";

import { isKnownWasOn, rememberWasOn } from "./automaticAssistantProgress";
import { isAssistantByHand } from "./generalModeSignIn";
import {
  agentModelSelections,
  foundNoProvider,
  isUnanswered,
  type newSignInAssistantStep,
} from "./newSignInAssistantStep";

interface AssistantEnvironment {
  readonly accountId: string;
  /** False once the sign-in this attempt began for is gone; it then does not act. */
  readonly isCurrent: () => boolean;
  /** What the client knows now; whether the owner used the controls is checked here. */
  readonly readStep: () => ReturnType<typeof newSignInAssistantStep>;
  readonly readProviders: () => ReadonlyArray<ServerProvider>;
  readonly getState: () => Promise<AtomCommandResult<PersonalAgentState, unknown>>;
  readonly askOthers: () => ReturnType<typeof askOtherComputers>;
  readonly enable: (
    input: PersonalAgentEnableAutomaticallyInput,
  ) => Promise<AtomCommandResult<PersonalAgentState, unknown>>;
  /** This attempt turned it on: it was off before. */
  readonly onTurnedOn: (state: PersonalAgentState) => void;
}

/**
 * `unanswered` and `unseen`, for a computer that is away, are worth asking again at any time,
 * `noProvider` only once a provider changes, the others not while things stand as they do.
 */
export type AssistantOutcome = "on" | "wasOn" | "over" | "unanswered" | "unseen" | "noProvider";

export async function settleNewSignInAssistant(
  environment: AssistantEnvironment,
): Promise<AssistantOutcome> {
  if (isKnownWasOn(environment.accountId)) return "wasOn";
  const outcome = await attempt(environment);
  if (outcome === "wasOn") rememberWasOn(environment.accountId);
  return environment.isCurrent() ? outcome : "unanswered";
}

async function attempt({
  accountId,
  isCurrent,
  readStep,
  readProviders,
  getState,
  askOthers,
  enable,
  onTurnedOn,
}: AssistantEnvironment): Promise<AssistantOutcome> {
  const stepNow = () => {
    if (!isCurrent()) return "wait";
    return isAssistantByHand(accountId) ? "never" : readStep();
  };
  const before = stepNow();
  if (before === "wait") return "unanswered";
  if (before === "never") return "over";
  const current = await getState();
  if (isUnanswered(current)) return "unanswered";
  if (current._tag === "Failure") return "over";
  if (current.value.enabled) return "on";
  if (wasFwaiBotOn(current.value)) return "wasOn";
  // An older environment would let colleagues' requests run without the owner's consent.
  if (current.value.asksBeforeHandling !== true) return "over";
  const others = await askOthers();
  if (others !== "neverOn") return others;
  const now = stepNow();
  if (now === "wait") return "unanswered";
  if (now === "never") return "over";
  const [first, ...rest] = agentModelSelections(readProviders());
  if (now === "noProvider" || first === undefined) return "noProvider";
  const result = await enable({ modelSelections: [first, ...rest] });
  if (foundNoProvider(result)) return "noProvider";
  if (isUnanswered(result)) return "unanswered";
  if (result._tag === "Failure" || !result.value.enabled) return "over";
  if (isCurrent()) onTurnedOn(result.value);
  return "on";
}
