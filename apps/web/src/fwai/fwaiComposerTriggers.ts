import { ASK_TARGET_TRIGGER } from "@t3tools/client-runtime/sharing/personal-agent";

import type { ComposerTrigger } from "../composer-logic";

/** Sharing, link groups and `/ask` (#20, #21, #22). */
export type FwaiComposerTriggerKind = "share-target" | "link-target" | "ask-target";
export type FwaiComposerSlashCommand = "share" | "link" | "ask";
export type ComposerTeamCommand = "share" | "link";

// `/share <name>` and `/link <thread>` take the rest of the line, spaces included: names and
// thread titles have spaces.
const TEAM_COMMAND_TRIGGER = /^\/(share|link)[ \t]+([^\n]*)$/i;

/** Runs before upstream's trigger detection; `cursor` is already clamped. */
export function detectFwaiComposerTrigger(text: string, cursor: number): ComposerTrigger | null {
  // #22: `/ask <name>` picks a colleague until the name ends; the rest is the request.
  const askCommand = ASK_TARGET_TRIGGER.exec(text.slice(0, cursor));
  if (askCommand) {
    const query = askCommand[1] ?? "";
    return { kind: "ask-target", query, rangeStart: cursor - query.length, rangeEnd: cursor };
  }
  const teamCommand = TEAM_COMMAND_TRIGGER.exec(text.slice(0, cursor));
  if (teamCommand) {
    const query = teamCommand[2] ?? "";
    return {
      kind: teamCommand[1]?.toLowerCase() === "share" ? "share-target" : "link-target",
      query,
      rangeStart: cursor - query.length,
      rangeEnd: cursor,
    };
  }
  return null;
}

/** A whole message that is `/share <name>` or `/link <thread>`; the name may be empty. */
export function parseComposerTeamCommand(
  text: string,
): { readonly command: ComposerTeamCommand; readonly name: string } | null {
  const match = /^\/(share|link)(?:\s+([^]*))?$/i.exec(text.trim());
  if (!match) return null;
  return {
    command: match[1]?.toLowerCase() === "share" ? "share" : "link",
    name: (match[2] ?? "").trim(),
  };
}
