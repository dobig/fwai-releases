// fwai: the run-mode gate's pure decisions (modeGate.ts): which calls the §7d matrix judges, its
// answer given the caller's modes, and what a caller with no thread is told. modeGate reads the
// modes and acts; `fwai_tool_permissions` answers from the same functions.
import type { RuntimeMode } from "@t3tools/contracts";

import { given } from "../argumentValues.ts";
import { argumentCallFacts } from "./callFacts.ts";
import {
  type CallerModes,
  type ModeCall,
  type ModeDecision,
  modeCall,
  modeDecision,
  APPROVE_FOR_OTHERS_NO_THREAD_TEXT,
  ISSUE_IDENTITY_NO_THREAD_TEXT,
  NO_CARD_TEXT,
} from "./modeDecision.ts";
import type { SelfProtection } from "./selfProtection.ts";
import type { ToolCondition } from "./toolPermissions.ts";

export interface CallerRunModes extends CallerModes {
  readonly unattended: boolean;
  /** See `ModeDecisionInput.ownerOwnRun`. */
  readonly ownerOwnRun?: boolean | undefined;
}

export interface ModeGateDecision {
  readonly call: ModeCall;
  readonly modes: CallerModes;
  readonly decision: ModeDecision;
}

/** The facts the call's arguments and its self-protection tell, without asking any service. */
export const staticModeFacts = (
  name: string,
  args: Readonly<Record<string, unknown>>,
  guarded: SelfProtection | undefined,
): ReadonlySet<ToolCondition> => {
  const facts = new Set(argumentCallFacts(name, args));
  if (guarded?.kind === "confirm") facts.add("call.cutsOffCaller");
  return facts;
};

/** Rows every mode runs unasked, so their modes are never read. */
const ALWAYS: ReadonlySet<ModeCall["row"]> = new Set(["read", "output", "subagents"]);

/**
 * The call the matrix judges; `undefined` when it has none to give and the declaration decides: a
 * call the table does not cover, a row every mode runs, or a read-only client's non-sensitive call
 * (its declaration refuses its writes in its own words).
 */
export const matrixCall = (
  name: string,
  args: Readonly<Record<string, unknown>>,
  facts: ReadonlySet<ToolCondition>,
  caller: { readonly subagent: boolean; readonly readOnlyClient: boolean },
): ModeCall | undefined => {
  const call = modeCall(name, args, facts);
  if (call === undefined) return undefined;
  if (ALWAYS.has(call.row) && !(caller.subagent && call.accountOrClient)) return undefined;
  if (caller.readOnlyClient && call.row !== "sensitiveRead") return undefined;
  return call;
};

/**
 * The matrix's answer for a call it judges, given the caller's modes: `unreadable` refuses it
 * (modes that failed to read, or a gone thread's host write or `run_on_local`), `undefined` leaves
 * it to the declaration.
 */
export const matrixDecision = (
  call: ModeCall,
  modes: CallerRunModes | "unreadable" | undefined,
  caller: { readonly subagent: boolean; readonly broadestRuntimeMode: RuntimeMode | undefined },
): ModeGateDecision | "unreadable" | undefined => {
  // Every row here asks or refuses in some mode: a run whose modes failed to read runs none.
  if (modes === "unreadable") return modes;
  // A thread that is gone has no modes: nothing changes the user's computer for it.
  if (modes === undefined) {
    return call.hostWrite || call.row === "runOnLocal" ? "unreadable" : undefined;
  }
  const decision = modeDecision({
    interactionMode: modes.interactionMode,
    runtimeMode: modes.runtimeMode,
    subagent: caller.subagent,
    broadestRuntimeMode: caller.broadestRuntimeMode,
    call,
    unattended: modes.unattended,
    ownerOwnRun: modes.ownerOwnRun,
  });
  return {
    call,
    modes: { runtimeMode: modes.runtimeMode, interactionMode: modes.interactionMode },
    decision,
  };
};

/** What a caller with no thread is told for a call that needs a card: it has nowhere to show one. */
export const noThreadCardText = (row: ModeCall["row"]) =>
  row === "approveForOthers"
    ? APPROVE_FOR_OTHERS_NO_THREAD_TEXT
    : row === "issueIdentity"
      ? ISSUE_IDENTITY_NO_THREAD_TEXT
      : NO_CARD_TEXT;

/** `request_secret` opening the person's own secret prompt: that prompt is their confirmation. */
export const opensSecretPrompt = (name: string, args: Readonly<Record<string, unknown>>) =>
  name === "request_secret" && !given(args.name) && !given(args.value);
