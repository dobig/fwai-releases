import { ASK_TARGET_TRIGGER } from "@t3tools/client-runtime/sharing/personal-agent";
import {
  detectComposerTrigger,
  type ComposerTrigger,
  type ComposerTriggerKind,
} from "@t3tools/shared/composerTrigger";

export type MobileComposerTriggerKind = ComposerTriggerKind | "ask-target" | "link-target";

export interface MobileComposerTrigger extends Omit<ComposerTrigger, "kind"> {
  readonly kind: MobileComposerTriggerKind;
}

// `/link <thread>` takes the rest of the line, spaces included: thread titles have spaces.
const LINK_TARGET_TRIGGER = /^\/link[ \t]+([^\n]*)$/i;

/**
 * The composer's trigger with fwai's `/ask <name>` and `/link <thread>` pickers, which hold
 * while the message starts with them; the shared detection covers everything else.
 */
export function detectMobileComposerTrigger(
  text: string,
  cursor: number,
): MobileComposerTrigger | null {
  const end = Number.isFinite(cursor)
    ? Math.max(0, Math.min(text.length, Math.floor(cursor)))
    : text.length;
  const prefix = text.slice(0, end);
  const ask = ASK_TARGET_TRIGGER.exec(prefix);
  if (ask) {
    const query = ask[1] ?? "";
    return { kind: "ask-target", query, rangeStart: end - query.length, rangeEnd: end };
  }
  const link = LINK_TARGET_TRIGGER.exec(prefix);
  if (link) {
    const query = link[1] ?? "";
    return { kind: "link-target", query, rangeStart: end - query.length, rangeEnd: end };
  }
  return detectComposerTrigger(text, cursor);
}

/** What follows `/link` in a message that is one, or null. */
export function parseComposerLinkCommand(text: string): string | null {
  const match = /^\/link(?:\s+([^]*))?$/i.exec(text.trim());
  return match ? (match[1] ?? "").trim() : null;
}
