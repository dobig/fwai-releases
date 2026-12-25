import type { LinkCandidate } from "@t3tools/client-runtime/link-groups";
import { msg } from "gt-react-native";

import type { AppSymbolName } from "../components/ui/AppSymbol";
import type { MessageResolver } from "../i18n/messages";

/** Menu items of the `/ask` and `/link` pickers (#21, #22). */
export type FwaiComposerCommandItem =
  | {
      readonly id: string;
      readonly type: "ask-target";
      readonly accountId: string;
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "link-target";
      readonly candidate: LinkCandidate;
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "link-group";
      readonly label: string;
      readonly description: string;
      /** Where the typed group name starts; picking replaces it. */
      readonly replaceFrom: number;
    };

export function isFwaiComposerItem(item: {
  readonly type: string;
}): item is FwaiComposerCommandItem {
  return item.type === "ask-target" || item.type === "link-target" || item.type === "link-group";
}

export function fwaiComposerItemIcon(item: FwaiComposerCommandItem): AppSymbolName {
  switch (item.type) {
    case "link-target":
      return "text.bubble";
    case "ask-target":
      return "person.crop.circle";
    case "link-group":
      return "link";
  }
}

/** The picker's group heading; null for upstream's trigger kinds. */
export function fwaiGroupLabel(
  triggerKind: string | null,
  resolve: MessageResolver,
): string | null {
  if (triggerKind === "ask-target") return resolve(msg("People"));
  if (triggerKind === "link-target") return resolve(msg("Threads"));
  return null;
}
