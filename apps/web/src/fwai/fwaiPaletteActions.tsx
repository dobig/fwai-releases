import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import { useGT, useMessages, type GT } from "gt-react";
import {
  BotMessageSquareIcon,
  FocusIcon,
  Link2Icon,
  MessagesSquareIcon,
  SearchIcon,
  UserPlusIcon,
  UsersIcon,
} from "lucide-react";

import { openLinkThreadsDialog } from "../components/chat/linkGroupsDialogState";
import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "../components/CommandPalette.logic";
import { openPersonalAgent } from "../components/personalAgent/openPersonalAgent";
import { toggleTeamPanel } from "../components/sharing/TeamPanelToggle";
import { useOrganizationDirectory } from "../components/sharing/colleagues";
import { openThreadShareDialog } from "../components/sharing/threadShareDialogState";
import { useComposerDraftStore } from "../composerDraftStore";
import type { MessageResolver } from "../i18n/messages";
import { FWAI_CONNECT_MCP_ACCESS } from "../fwaiFeatures";
import { CHAT_CONTACTS_PATH, CHAT_HOME_PATH, isChatPath } from "./chat/chatRoutes";
import { FOCUS_COPY } from "./focus/focusCopy";
import { FOCUS_PATH, useFocusEnabled } from "./focus/focusSetting";
import { requestAddContactDialog } from "./chat/FwaiChatContactRequests";
import { focusChatSearch } from "./chat/chatSearchState";
import { fwaiPluginPaletteActions } from "./plugins/fwaiPluginPaletteActions";
import { fwaiOpenablePluginsAtom, fwaiPluginEnvironmentIdsAtom } from "./plugins/pluginState";
import { chat } from "../state/chat";
import { serverEnvironment } from "../state/server";
import { canShareWithOrganizationAtom, isSharedEnvironmentAtom } from "../state/sharing";

export interface FwaiPaletteActions {
  /** Share, team and `/ask`, listed before upstream's guest share. */
  readonly sharing: ReadonlyArray<CommandPaletteActionItem>;
  /** Link with…, listed after upstream's guest share. */
  readonly links: ReadonlyArray<CommandPaletteActionItem>;
  /** Open personal agent and, while messages are on, open messages; before upstream's issues. */
  readonly personalAgent: ReadonlyArray<CommandPaletteActionItem>;
}

export interface FwaiPaletteAccess {
  readonly canShareWithOrganization: boolean;
  readonly canAskPersonalAgent: boolean;
  readonly isShared: boolean;
  readonly canOpenPersonalAgent: boolean;
  readonly canLink: boolean;
  /** The account turned messages and group chats on. */
  readonly canOpenMessages: boolean;
  /** This build has Focus and its Labs switch is on. */
  readonly canOpenFocus?: boolean;
}

export function useFwaiPaletteActions(input: {
  readonly activeThread: EnvironmentThreadShell | null;
  readonly navigate: AnyRouter["navigate"];
}): FwaiPaletteActions {
  const gt = useGT();
  const environmentId = input.activeThread?.environmentId ?? ("" as EnvironmentId);
  const canShareWithOrganization = useAtomValue(canShareWithOrganizationAtom(environmentId));
  const canAskPersonalAgent = useAtomValue(
    serverEnvironment.askPersonalAgent.permissionAtom(environmentId),
  );
  const isShared = useAtomValue(isSharedEnvironmentAtom(environmentId));
  const canOpenPersonalAgent = useOrganizationDirectory() !== null;
  const canLink = useAtomValue(serverEnvironment.createLinkGroup.permissionAtom(environmentId));
  const canOpenMessages = useAtomValue(chat.enabledAtom);
  const canOpenFocus = useFocusEnabled();
  const m = useMessages();
  const plugins = useAtomValue(fwaiOpenablePluginsAtom);
  const canManagePlugins = useAtomValue(fwaiPluginEnvironmentIdsAtom).length > 0;
  const actions = buildFwaiPaletteActions({
    activeThread: input.activeThread,
    access: {
      canShareWithOrganization,
      canAskPersonalAgent,
      isShared,
      canOpenPersonalAgent,
      canLink,
      canOpenMessages,
      canOpenFocus,
    },
    gt,
    m,
    navigate: input.navigate,
  });
  return {
    ...actions,
    personalAgent: [
      ...actions.personalAgent,
      ...fwaiPluginPaletteActions(gt, {
        plugins,
        canManage: canManagePlugins,
        navigate: input.navigate,
      }),
    ],
  };
}

export function buildFwaiPaletteActions(input: {
  readonly activeThread: Pick<EnvironmentThreadShell, "environmentId" | "id" | "lineage"> | null;
  readonly access: FwaiPaletteAccess;
  readonly gt: GT;
  readonly m?: MessageResolver;
  readonly navigate: AnyRouter["navigate"];
}): FwaiPaletteActions {
  const { activeThread, gt } = input;
  const { canShareWithOrganization, canAskPersonalAgent, isShared, canOpenPersonalAgent, canLink } =
    input.access;
  const sharing: CommandPaletteActionItem[] = [];
  const links: CommandPaletteActionItem[] = [];
  const personalAgent: CommandPaletteActionItem[] = [];

  if (activeThread) {
    const threadRef = scopeThreadRef(activeThread.environmentId, activeThread.id);
    if (canShareWithOrganization) {
      sharing.push({
        kind: "action",
        value: "action:share-thread-with-organization",
        searchTerms: ["share", "organization", "team", "colleague", "project", "collaborator"],
        title: gt`Share thread`,
        icon: <UsersIcon className={ITEM_ICON_CLASS} />,
        run: async () => {
          openThreadShareDialog(threadRef);
        },
      });
    }
    sharing.push({
      kind: "action",
      value: "action:toggle-team-panel",
      searchTerms: ["team", "organization", "members", "colleagues", "projects", "share"],
      title: gt`Team`,
      icon: <UsersIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand: "team.toggle",
      run: async () => {
        toggleTeamPanel(threadRef);
      },
    });
    // #22: starts `/ask ` in the thread's composer; the people picker opens from there.
    if (canAskPersonalAgent && !isShared) {
      sharing.push({
        kind: "action",
        value: "action:ask-colleague-agent",
        searchTerms: ["ask", "colleague", "agent", "personal agent", "question", "team"],
        title: gt`Ask a colleague's agent`,
        icon: <BotMessageSquareIcon className={ITEM_ICON_CLASS} />,
        run: async () => {
          useComposerDraftStore.getState().setPrompt(threadRef, "/ask ");
        },
      });
    }
    if (canLink && activeThread.lineage.relationshipToParent !== "subagent") {
      links.push({
        kind: "action",
        value: "action:link-threads",
        searchTerms: ["link", "threads", "group", "peer", "assign", "collaborate"],
        title: gt`Link with…`,
        icon: <Link2Icon className={ITEM_ICON_CLASS} />,
        run: async () => {
          openLinkThreadsDialog(threadRef);
        },
      });
    }
  }

  if (canOpenPersonalAgent) {
    personalAgent.push({
      kind: "action",
      value: "action:personal-agent",
      searchTerms: ["personal agent", "agent", "ask", "requests", "inbox", "approve"],
      title: gt`Open personal agent`,
      icon: <BotMessageSquareIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await openPersonalAgent({ navigate: input.navigate });
      },
    });
  }

  if (input.access.canOpenFocus === true && input.m !== undefined) {
    personalAgent.push({
      kind: "action",
      value: "action:open-focus",
      searchTerms: ["focus", "waiting", "approvals", "questions", "pending", "all tasks"],
      title: input.m(FOCUS_COPY.open),
      icon: <FocusIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await input.navigate({ to: FOCUS_PATH });
      },
    });
  }

  if (input.access.canOpenMessages) {
    personalAgent.push({
      kind: "action",
      value: "action:open-messages",
      searchTerms: ["messages", "chat", "group", "direct", "contacts", "conversations"],
      title: gt`Open messages`,
      icon: <MessagesSquareIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await input.navigate({ to: CHAT_HOME_PATH });
      },
    });
    personalAgent.push({
      kind: "action",
      value: "action:search-messages",
      searchTerms: ["search", "find", "messages", "chat", "conversations"],
      title: gt({ context: "button or field, search chat messages" })`Search messages`,
      icon: <SearchIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        // The chat sidebar, and so its search field, shows on chat pages only.
        if (!isChatPath(window.location.pathname)) await input.navigate({ to: CHAT_HOME_PATH });
        focusChatSearch();
      },
    });
    personalAgent.push({
      kind: "action",
      value: "action:add-contact",
      searchTerms: ["add", "contact", "friend", "username", "email", "request"],
      title: gt({
        context: "button, ask someone by username or email to be a contact",
      })`Add contact`,
      icon: <UserPlusIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await input.navigate({ to: CHAT_CONTACTS_PATH });
        requestAddContactDialog();
      },
    });
  }

  return { sharing, links, personalAgent };
}

const HIDDEN_WHILE_CONNECT_MCP_OFF = new Set(["action:use-in-another-app"]);

/** Drops upstream palette actions for features fwai keeps off (Connect MCP access). */
export function removeFwaiHiddenPaletteActions(
  items: Array<{ readonly value: string }>,
  connectMcpAccess: boolean = FWAI_CONNECT_MCP_ACCESS,
): void {
  if (connectMcpAccess) return;
  for (let index = items.length - 1; index >= 0; index--) {
    if (HIDDEN_WHILE_CONNECT_MCP_OFF.has(items[index]!.value)) items.splice(index, 1);
  }
}
