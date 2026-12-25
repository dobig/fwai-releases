// fwai: the thread bar's menu for a thread that is the AI of one group or several
// (dobig/fwai_code#723). Each id is "<action>:<bot id>", so an action acts on one binding only.
import {
  CHAT_BOT_COPY,
  chatBotStatusText,
  chatBotTakesRequests,
} from "@t3tools/client-runtime/state/chat";
import type { ChatBot } from "@t3tools/contracts";
import { type M, mSource } from "gt-react-native";

export type ChatBotBarAction = "open" | "pause" | "resume" | "unbind";

export interface ChatBotBarItem {
  readonly id: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly destructive?: boolean;
  readonly subactions?: ReadonlyArray<ChatBotBarItem>;
}

const ACTIONS: ReadonlyArray<ChatBotBarAction> = ["open", "pause", "resume", "unbind"];

/**
 * One binding's actions flat, or a section per group (its title, its status when not active)
 * holding that group's actions. `titles` follows `bots`.
 */
export function chatBotBarItems(
  bots: ReadonlyArray<Pick<ChatBot, "id" | "status">>,
  titles: ReadonlyArray<string>,
  canOperate: boolean,
  m: M = mSource,
): ReadonlyArray<ChatBotBarItem> {
  const bindingActions = (
    bot: Pick<ChatBot, "id" | "status">,
    openTitle: string,
  ): Array<ChatBotBarItem> => [
    { id: `open:${bot.id}`, title: openTitle },
    ...(chatBotTakesRequests(bot.status)
      ? [{ id: `pause:${bot.id}`, title: m(CHAT_BOT_COPY.pause) }]
      : []),
    ...(bot.status === "paused"
      ? [{ id: `resume:${bot.id}`, title: m(CHAT_BOT_COPY.resume) }]
      : []),
    // Unbinding goes through the environment, which needs a session that may operate it.
    ...(canOperate
      ? [{ id: `unbind:${bot.id}`, title: m(CHAT_BOT_COPY.unbind), destructive: true }]
      : []),
  ];
  if (bots.length === 1) return bindingActions(bots[0]!, titles[0]!);
  return bots.map((bot, index) => ({
    id: `group:${bot.id}`,
    title: titles[index]!,
    ...(bot.status === "active" ? {} : { subtitle: chatBotStatusText(bot.status, m) }),
    subactions: bindingActions(bot, m(CHAT_BOT_COPY.openGroup)),
  }));
}

/** The action and binding a menu id names, or null for a section or an unknown id. */
export function parseChatBotBarAction(
  event: string,
): { readonly action: ChatBotBarAction; readonly botId: string } | null {
  const split = event.indexOf(":");
  if (split < 0) return null;
  const action = ACTIONS.find((item) => item === event.slice(0, split));
  return action === undefined ? null : { action, botId: event.slice(split + 1) };
}
