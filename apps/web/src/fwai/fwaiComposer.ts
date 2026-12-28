import type {
  EnvironmentId,
  PersonalAgentAskOrigin,
  RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import { hasFixedRuntimeMode } from "@t3tools/client-runtime/fwai/personal-agent-window";
import { msg } from "gt-react";

import type { MessageResolver } from "../i18n/messages";
import type { ComposerCommandItem } from "../components/chat/ComposerCommandMenu";
import { useComposerAskCommand } from "../components/chat/useComposerAskCommand";
import { useComposerTeamCommands } from "../components/chat/useComposerTeamCommands";
import { extendReplacementRangeForTrailingSpace, type ComposerTrigger } from "../composer-logic";

/** Picks on a reply's ```options blocks are something to send, even with no text. */
export { useHasPendingInlinePicks } from "./inlineOptions/FwaiInlineOptions";

/** A collaborator's answers in a colleague's shared thread (#20); the owner answers everything. */
export interface FwaiComposerAccess {
  readonly answerQuestions: boolean;
  readonly answerApprovals: boolean;
}

const FIXED_MODE = msg("fwai Bot always works in this mode. It cannot be changed.");

/**
 * Whether the composer offers a mode, as a `flatMap` step. A collaborator whose share asks the
 * owner to approve may only tighten the thread's mode; the agent's window has the server's alone.
 */
export function fwaiRuntimeModeOffered(
  access: FwaiComposerAccess,
  runtimeMode: RuntimeMode,
  threadId: ThreadId | null,
  m: MessageResolver,
) {
  const fixed = threadId !== null && hasFixedRuntimeMode(threadId);
  return <Option extends { readonly mode: RuntimeMode; readonly description: string }>(
    option: Option,
  ): Option[] => {
    if (option.mode === runtimeMode) {
      return [fixed ? { ...option, description: m(FIXED_MODE) } : option];
    }
    const offered = access.answerApprovals || option.mode === "approval-required";
    return !fixed && offered ? [option] : [];
  };
}

/**
 * `/share`, `/link` and `/ask` (#20, #21, #22): their pickers own the composer trigger while they
 * are open, and their commands never reach this thread's agent.
 */
export function useFwaiComposerCommands(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly trigger: ComposerTrigger | null;
  readonly origin: PersonalAgentAskOrigin | null;
}) {
  const { environmentId, threadId, trigger } = input;
  const teamCommands = useComposerTeamCommands({ environmentId, threadId, trigger });
  const askCommand = useComposerAskCommand({
    environmentId,
    threadId,
    trigger,
    origin: input.origin,
  });
  return {
    teamCommands,
    askCommand,
    trigger:
      teamCommands.allowsTrigger(trigger) && askCommand.allowsTrigger(trigger) ? trigger : null,
  };
}

export type FwaiComposerCommands = ReturnType<typeof useFwaiComposerCommands>;

export function fwaiAskOrigin(
  projectId: PersonalAgentAskOrigin["projectId"] | null | undefined,
  modelSelection: PersonalAgentAskOrigin["modelSelection"],
): PersonalAgentAskOrigin | null {
  return projectId === null || projectId === undefined ? null : { projectId, modelSelection };
}

type ApplyPromptReplacement = (
  rangeStart: number,
  rangeEnd: number,
  replacement: string,
  options?: { expectedText?: string },
) => boolean;

export interface FwaiComposerEditor {
  readonly applyPromptReplacement: ApplyPromptReplacement;
  readonly setHighlightedItemId: (id: string | null) => void;
  readonly dismissTrigger: (trigger: ComposerTrigger) => void;
}

/** Applies a `/share`, `/link` or `/ask` pick. Returns false for items upstream handles. */
export function selectFwaiComposerItem(
  commands: Pick<FwaiComposerCommands, "teamCommands" | "askCommand">,
  item: ComposerCommandItem,
  snapshot: { readonly value: string },
  trigger: ComposerTrigger,
  editor: FwaiComposerEditor,
): boolean {
  const { applyPromptReplacement, setHighlightedItemId, dismissTrigger } = editor;
  if (item.type === "ask-target") {
    if (trigger.kind !== "ask-target") return true;
    commands.askCommand.rememberPick(item);
    const replacement = `${item.label} `;
    const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, replacement, {
      expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
    });
    if (applied) setHighlightedItemId(null);
    return true;
  }
  if (item.type === "link-target") {
    if (trigger.kind !== "link-target") return true;
    commands.teamCommands.rememberPick(item);
    // The brackets say where the title ends; its purpose, own: and group: may follow.
    const replacement = `[${item.label}] `;
    const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, replacement, {
      expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
    });
    if (applied) setHighlightedItemId(null);
    return true;
  }
  if (item.type === "link-group") {
    if (trigger.kind !== "link-target") return true;
    if (item.replaceFrom < trigger.rangeStart || item.replaceFrom > trigger.rangeEnd) return true;
    const applied = applyPromptReplacement(item.replaceFrom, trigger.rangeEnd, item.label, {
      expectedText: snapshot.value.slice(item.replaceFrom, trigger.rangeEnd),
    });
    if (applied) {
      setHighlightedItemId(null);
      // Enter now sends the command instead of picking the group again.
      dismissTrigger({ ...trigger, rangeEnd: item.replaceFrom + item.label.length });
    }
    return true;
  }
  if (item.type === "share-target") {
    if (trigger.kind !== "share-target") return true;
    commands.teamCommands.rememberPick(item);
    const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, item.label, {
      expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
    });
    if (applied) {
      setHighlightedItemId(null);
      // Enter now sends the command instead of picking the suggestion again.
      dismissTrigger({
        ...trigger,
        query: item.label,
        rangeEnd: trigger.rangeStart + item.label.length,
      });
    }
    return true;
  }
  if (
    item.type === "slash-command" &&
    (item.command === "share" || item.command === "link" || item.command === "ask")
  ) {
    const replacement = `/${item.command} `;
    const replacementRangeEnd = extendReplacementRangeForTrailingSpace(
      snapshot.value,
      trigger.rangeEnd,
      replacement,
    );
    const applied = applyPromptReplacement(trigger.rangeStart, replacementRangeEnd, replacement, {
      expectedText: snapshot.value.slice(trigger.rangeStart, replacementRangeEnd),
    });
    if (applied) setHighlightedItemId(null);
    return true;
  }
  return false;
}

/**
 * Sends `/share`, `/link` or `/ask` instead of a message. Returns false when the prompt is not one
 * of them, or the composer carries anything a command cannot take (attachments, contexts, an answer).
 */
export function submitFwaiComposerCommand(
  commands: Pick<FwaiComposerCommands, "teamCommands" | "askCommand">,
  input: {
    readonly prompt: string;
    readonly hasContext: boolean;
    readonly currentPrompt: () => string;
    readonly applyPromptReplacement: ApplyPromptReplacement;
  },
): boolean {
  const { prompt } = input;
  if (input.hasContext) return false;
  const command = commands.askCommand.run(prompt) ?? commands.teamCommands.run(prompt);
  if (command === null) return false;
  void command.then((clear) => {
    if (!clear || input.currentPrompt() !== prompt) return;
    input.applyPromptReplacement(0, prompt.length, "", { expectedText: prompt });
  });
  return true;
}
