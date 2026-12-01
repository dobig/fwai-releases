import type { LinkCandidate } from "@t3tools/client-runtime/link-groups";
import type { ThreadShareTarget } from "@t3tools/contracts";
import { msg } from "gt-react";
import {
  Building2Icon,
  FolderIcon,
  Link2Icon,
  MessagesSquareIcon,
  UserRoundIcon,
} from "lucide-react";

import type { ComposerCommandItem } from "../components/chat/ComposerCommandMenu";
import type { ComposerTrigger, ComposerTriggerKind } from "../composer-logic";
import type { FwaiComposerTriggerKind } from "./fwaiComposerTriggers";

/** Menu items of the `/share`, `/link` and `/ask` pickers (#20, #21, #22). */
export type FwaiComposerCommandItem =
  | {
      id: string;
      type: "share-target";
      target: ThreadShareTarget;
      label: string;
      description: string;
    }
  | {
      id: string;
      type: "link-target";
      candidate: LinkCandidate;
      label: string;
      description: string;
    }
  | {
      id: string;
      type: "link-group";
      label: string;
      description: string;
      /** Where the group's name starts in the prompt. */
      replaceFrom: number;
    }
  | {
      id: string;
      type: "ask-target";
      accountId: string;
      label: string;
      description: string;
    };

/** What the composer menu reads from the `/share`, `/link` and `/ask` hooks. */
export interface FwaiMenuCommands {
  /** `/share` and `/link`, offered only to the thread's owner. */
  readonly teamCommands: {
    readonly shareAvailable: boolean;
    readonly linkAvailable: boolean;
    readonly items: ReadonlyArray<ComposerCommandItem>;
    readonly isLoading: boolean;
    readonly emptyState: string | null;
  };
  /** `/ask`, offered when the account is in an organization (#22). */
  readonly askCommand: {
    readonly available: boolean;
    readonly items: ReadonlyArray<ComposerCommandItem>;
    readonly isLoading: boolean;
    readonly emptyState: string | null;
  };
}

type SlashCommandItem = Extract<ComposerCommandItem, { type: "slash-command" }>;

const isTeamTrigger = (kind: ComposerTriggerKind | null) =>
  kind === "share-target" || kind === "link-target";

/** The picker's items; null for upstream's trigger kinds. */
export function fwaiMenuItems(
  kind: ComposerTriggerKind,
  commands: FwaiMenuCommands,
): ComposerCommandItem[] | null {
  if (isTeamTrigger(kind)) return [...commands.teamCommands.items];
  if (kind === "ask-target") return [...commands.askCommand.items];
  return null;
}

/** `/share`, `/ask` and `/link` take the whole message, so they are offered only at its start. */
export function fwaiSlashCommandItems(
  commands: FwaiMenuCommands,
  trigger: Pick<ComposerTrigger, "rangeStart">,
  gt: (message: string) => string,
): SlashCommandItem[] {
  if (trigger.rangeStart !== 0) return [];
  const items: SlashCommandItem[] = [];
  if (commands.teamCommands.shareAvailable) {
    items.push({
      id: "slash:share",
      type: "slash-command",
      command: "share",
      label: "/share",
      description: gt("Share this thread with a colleague, project, or your organization"),
    });
  }
  if (commands.askCommand.available) {
    items.push({
      id: "slash:ask",
      type: "slash-command",
      command: "ask",
      label: "/ask",
      description: gt("Ask a colleague's agent"),
    });
  }
  if (commands.teamCommands.linkAvailable) {
    items.push({
      id: "slash:link",
      type: "slash-command",
      command: "link",
      label: "/link",
      description: gt("Link this thread with another thread"),
    });
  }
  return items;
}

export function fwaiMenuLoading(kind: ComposerTriggerKind | null, commands: FwaiMenuCommands) {
  return (
    (isTeamTrigger(kind) && commands.teamCommands.isLoading) ||
    (kind === "ask-target" && commands.askCommand.isLoading)
  );
}

/** The picker's empty state; undefined for upstream's trigger kinds. */
export function fwaiMenuEmptyState(
  kind: ComposerTriggerKind | null,
  commands: FwaiMenuCommands,
  gt: (message: string) => string,
): string | undefined {
  if (isTeamTrigger(kind)) return commands.teamCommands.emptyState ?? gt("No matches.");
  if (kind === "ask-target") return commands.askCommand.emptyState ?? gt("No matches.");
  return undefined;
}

export function fwaiMenuSearchingLabel(
  kind: ComposerTriggerKind | null | undefined,
  gt: (message: string) => string,
): string | null {
  return kind === "share-target" || kind === "ask-target"
    ? gt("Searching your organization...")
    : null;
}

export const FWAI_LISTBOX_LABEL_BY_TRIGGER: Record<FwaiComposerTriggerKind, string> = {
  "share-target": msg("People and projects"),
  "link-target": msg("Threads"),
  "ask-target": msg("People"),
};

const ICON_CLASS = "size-4 shrink-0 text-secondary-label";

export function FwaiComposerItemIcon({ item }: { readonly item: ComposerCommandItem }) {
  switch (item.type) {
    case "link-target":
      return <MessagesSquareIcon aria-hidden="true" className={ICON_CLASS} />;
    case "share-target": {
      const Icon =
        item.target.kind === "account"
          ? UserRoundIcon
          : item.target.kind === "project"
            ? FolderIcon
            : Building2Icon;
      return <Icon aria-hidden="true" className={ICON_CLASS} />;
    }
    case "link-group":
      return <Link2Icon aria-hidden="true" className={ICON_CLASS} />;
    case "ask-target":
      return <UserRoundIcon aria-hidden="true" className={ICON_CLASS} />;
    default:
      return null;
  }
}
