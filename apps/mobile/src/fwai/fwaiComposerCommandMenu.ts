import type { EnvironmentId, PersonalAgentAskOrigin, ThreadId } from "@t3tools/contracts";
import { replaceTextRange } from "@t3tools/shared/composerTrigger";
import { msg } from "gt-react-native";

import type { MessageResolver } from "../i18n/messages";
import type { ComposerCommandItem } from "../features/threads/ComposerCommandPopover";
import {
  detectMobileComposerTrigger,
  type MobileComposerTrigger,
} from "../features/threads/composer-team-trigger";
import { useComposerTeamCommands } from "../features/threads/use-composer-team-commands";

export { detectMobileComposerTrigger };

/** fwai's `/share`, `/ask` and `/link`, offered where they work. */
export interface FwaiTeamSlashCommands {
  readonly share: boolean;
  readonly ask: boolean;
  readonly link: boolean;
}

type SlashCommandItem = Extract<ComposerCommandItem, { type: "slash-command" }>;

/** Offered at the start of a message only, after `/model`. */
export function fwaiSlashCommandItems(
  offered: FwaiTeamSlashCommands | undefined,
  query: string,
  resolve: MessageResolver,
): SlashCommandItem[] {
  const commands = [
    {
      id: "cmd:share",
      type: "slash-command",
      command: "share",
      label: "/share",
      description: resolve(
        msg("Share this thread with a colleague, project, or your organization"),
      ),
      offered: offered?.share === true,
    },
    {
      id: "cmd:ask",
      type: "slash-command",
      command: "ask",
      label: "/ask",
      description: resolve(msg("Ask a colleague's agent")),
      offered: offered?.ask === true,
    },
    {
      id: "cmd:link",
      type: "slash-command",
      command: "link",
      label: "/link",
      description: resolve(msg("Link this thread with another thread")),
      offered: offered?.link === true,
    },
  ] as const;
  const items: SlashCommandItem[] = [];
  for (const { offered: isOffered, ...item } of commands) {
    if (isOffered && item.command.includes(query)) items.push(item);
  }
  return items;
}

const isFwaiTrigger = (trigger: MobileComposerTrigger | null) =>
  trigger?.kind === "ask-target" || trigger?.kind === "link-target";

/**
 * `/share`, `/ask` and `/link` in the mobile composer (#20, #21, #22): the pickers own the trigger
 * while open, and the commands run here instead of reaching the agent.
 */
export function useFwaiComposerCommands(input: {
  readonly environmentId: EnvironmentId | null;
  readonly hasThread: boolean;
  readonly currentThreadId: ThreadId | null;
  readonly detectedTrigger: MobileComposerTrigger | null;
  readonly askOrigin: PersonalAgentAskOrigin | null;
  readonly onShare: (() => void) | undefined;
  readonly draftMessage: string;
  readonly onChangeDraftMessage: (value: string) => void;
  readonly setSelection: (selection: { start: number; end: number }) => void;
}) {
  const { detectedTrigger, onShare, hasThread } = input;
  const teamCommands = useComposerTeamCommands({
    environmentId: input.environmentId,
    threadId: hasThread ? input.currentThreadId : null,
    trigger: detectedTrigger,
    askOrigin: input.askOrigin,
  });
  const trigger = teamCommands.allowsTrigger(detectedTrigger) ? detectedTrigger : null;
  const replaceTrigger = (from: number, to: number, replacement: string) => {
    const result = replaceTextRange(input.draftMessage, from, to, replacement);
    input.onChangeDraftMessage(result.text);
    input.setSelection({ start: result.cursor, end: result.cursor });
  };
  return {
    trigger,
    slashCommands: {
      share: hasThread && onShare !== undefined,
      ask: teamCommands.askAvailable,
      link: teamCommands.linkAvailable,
    } satisfies FwaiTeamSlashCommands,
    /** The picker's items; null for upstream's triggers. */
    items: (current: MobileComposerTrigger): ComposerCommandItem[] | null =>
      isFwaiTrigger(current) ? teamCommands.items : null,
    /** Applies a pick; false for items upstream handles. */
    select: (item: ComposerCommandItem, current: MobileComposerTrigger): boolean =>
      fwaiSelectComposerItem(item, current, {
        rememberPick: teamCommands.rememberPick,
        replaceTrigger,
        onShare,
      }),
    isLoading: (upstream: boolean) => (isFwaiTrigger(trigger) ? teamCommands.isLoading : upstream),
    error: (upstream: string | null) =>
      isFwaiTrigger(trigger) ? (teamCommands.isLoading ? null : teamCommands.emptyState) : upstream,
    /** `/share`, `/ask` and `/link` run here instead of reaching the agent; null otherwise. */
    runTeamCommand: (prompt: string): Promise<boolean> | null => {
      if (onShare && hasThread && /^\/share(?:\s|$)/i.test(prompt.trim())) {
        onShare();
        return Promise.resolve(true);
      }
      return teamCommands.run(prompt);
    },
  };
}

type PickedItem = Extract<ComposerCommandItem, { type: "ask-target" | "link-target" }>;

/** Applies an `/ask` or `/link` pick or `/share`; false for items upstream handles. */
export function fwaiSelectComposerItem(
  item: ComposerCommandItem,
  current: Pick<MobileComposerTrigger, "kind" | "rangeStart" | "rangeEnd">,
  editor: {
    readonly rememberPick: (item: PickedItem) => void;
    readonly replaceTrigger: (from: number, to: number, replacement: string) => void;
    readonly onShare: (() => void) | undefined;
  },
): boolean {
  const { rememberPick, replaceTrigger, onShare } = editor;
  if (item.type === "ask-target") {
    if (current.kind !== "ask-target") return true;
    rememberPick(item);
    replaceTrigger(current.rangeStart, current.rangeEnd, `${item.label} `);
    return true;
  }
  if (item.type === "link-target") {
    if (current.kind !== "link-target") return true;
    rememberPick(item);
    // The brackets say where the title ends; its purpose, own: and group: may follow.
    replaceTrigger(current.rangeStart, current.rangeEnd, `[${item.label}] `);
    return true;
  }
  if (item.type === "link-group") {
    if (current.kind !== "link-target") return true;
    if (item.replaceFrom < current.rangeStart || item.replaceFrom > current.rangeEnd) return true;
    replaceTrigger(item.replaceFrom, current.rangeEnd, item.label);
    return true;
  }
  if (item.type === "slash-command" && item.command === "share" && onShare) {
    replaceTrigger(current.rangeStart, current.rangeEnd, "");
    onShare();
    return true;
  }
  return false;
}
