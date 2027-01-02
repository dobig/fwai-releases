import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { type EnvironmentId, FWAI_BOT_NAME, type ThreadId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { useMemo } from "react";

import type { AppSymbolName } from "../components/ui/AppSymbol";
import type { CommandPaletteItem } from "../features/keyboard/commandPaletteItems";
import { PullRequestGlyph } from "../features/pull-requests/pullRequestGlyphs";
import { useSelectWorkspaceTab } from "../features/layout/workspace/useSelectWorkspaceTab";
import { useOpenPersonalAgent } from "../features/personalAgent/personalAgentActions";
import { openSettings } from "../features/settings/settings-navigation";
import { openThreadShareSheet } from "../features/sharing/threadShareSheetState";
import { useThreadTeamActions } from "../features/threads/thread-links";
import { scopedThreadKey } from "../lib/scopedEntities";
import { chat } from "../state/chat";
import { fwaiChatPaletteItems } from "./fwaiChatPaletteItems";
import { fwaiInboxOfferedAtom } from "./confirmCards/confirmCardsState";
import { fwaiPluginEnvironmentIdsAtom } from "./plugins/pluginManagementState";
import { FWAI_INBOX_TAB_LABEL } from "./inbox/inboxCopy";
import { useCanShareThread } from "../state/sharing";
import { canCopyThreadAtom } from "./threadCopy/threadCopyState";
import { rememberComposerDraftSelection, setComposerDraftText } from "../state/use-composer-drafts";

export const FWAI_ACTION_ICONS: Record<string, AppSymbolName> = {
  shareThread: "person.badge.plus",
  sharing: "person.2",
  team: "person.2",
  personalAgent: "robot",
  messages: "bubble.left.and.bubble.right",
  inbox: "tray",
  pullsAndIssues: PullRequestGlyph.pullRequest,
  searchMessages: "magnifyingglass",
  addContact: "person.badge.plus",
  askColleagueAgent: "questionmark.bubble",
  linkThreads: "link",
  copyThread: "doc.on.doc",
  managePlugins: "puzzlepiece.extension",
};

/**
 * fwai's command palette entries: fwai Bot, sharing, secrets, plugins and team settings (listed
 * after Scheduled tasks), and share, `/ask`, Link with… and Copy to… for the open thread (after upstream's
 * thread actions). Memoized so the palette's own item list stays memoized.
 */
export function useFwaiPaletteActions(
  activeThreadRef: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId } | null,
  activeThread: EnvironmentThreadShell | null,
) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const openPersonalAgent = useOpenPersonalAgent();
  const canShare = useCanShareThread(activeThreadRef?.environmentId ?? null);
  const teamActions = useThreadTeamActions(activeThreadRef?.environmentId ?? null);
  const { ask, link } = teamActions;
  const chatEnabled = useAtomValue(chat.enabledAtom);
  const inboxOffered = useAtomValue(fwaiInboxOfferedAtom);
  const pluginsOn = useAtomValue(fwaiPluginEnvironmentIdsAtom).length > 0;
  const canCopy = useAtomValue(
    canCopyThreadAtom(activeThreadRef?.environmentId ?? ("" as EnvironmentId)),
  );
  const selectTab = useSelectWorkspaceTab();
  return useMemo(() => {
    const settings: CommandPaletteItem[] = [
      ...fwaiChatPaletteItems({
        gt,
        chatEnabled,
        selectTab,
        navigate: (screen) => navigation.navigate(screen),
      }),
      ...(inboxOffered
        ? [
            {
              key: "inbox",
              kind: "action" as const,
              title: m(FWAI_INBOX_TAB_LABEL),
              searchTerms: ["notifications", "sync", "deletions", "held"],
              run: () => selectTab("inbox"),
            },
          ]
        : []),
      {
        key: "pullsAndIssues",
        kind: "action",
        title: gt`Pull requests and issues`,
        searchTerms: ["pull requests", "issues", "pulls", "prs"],
        run: () => openSettings(navigation, "SettingsFwaiPullsAndIssues"),
      },
      {
        key: "personalAgent",
        kind: "action",
        title: FWAI_BOT_NAME,
        searchTerms: ["personal agent", "agent", "ask", "requests", "approve"],
        run: openPersonalAgent,
      },
      {
        key: "sharing",
        kind: "action",
        title: gt`Sharing`,
        searchTerms: ["shared threads", "share requests", "organization", "revoke"],
        run: () => openSettings(navigation, "SettingsSharing"),
      },
      {
        key: "secrets",
        kind: "action",
        title: gt`Secrets`,
        searchTerms: ["vault", "passwords", "tokens", "credentials"],
        run: () => openSettings(navigation, "SettingsSecrets"),
      },
      ...(pluginsOn
        ? [
            {
              key: "managePlugins",
              kind: "action" as const,
              title: gt`Manage plugins`,
              searchTerms: ["plugins", "manage", "approve", "review", "update", "extensions"],
              run: () => openSettings(navigation, "SettingsFwaiPlugins"),
            },
          ]
        : []),
      {
        key: "team",
        kind: "action",
        title: gt`Team`,
        searchTerms: ["organization", "members", "colleagues", "projects"],
        run: () => openSettings(navigation, "SettingsTeam"),
      },
    ];
    const thread: CommandPaletteItem[] = [];
    if (activeThreadRef) {
      if (canShare) {
        thread.push({
          key: "shareThread",
          kind: "action",
          title: gt`Share thread`,
          searchTerms: ["share", "organization", "team", "colleague", "invite", "link", "guest"],
          run: () => openThreadShareSheet(activeThreadRef),
        });
      }
      // Starts `/ask ` in the thread's composer; the people picker opens from there.
      if (activeThread !== null && ask) {
        const draftKey = scopedThreadKey(activeThread.environmentId, activeThread.id);
        thread.push({
          key: "askColleagueAgent",
          kind: "action",
          title: gt`Ask a colleague's agent`,
          searchTerms: ["ask", "colleague", "agent", "personal agent", "question", "team"],
          run: () => {
            setComposerDraftText(draftKey, "/ask ");
            rememberComposerDraftSelection(draftKey, "/ask ", { start: 5, end: 5 });
          },
        });
      }
      if (
        activeThread !== null &&
        link &&
        activeThread.lineage.relationshipToParent !== "subagent"
      ) {
        const params = {
          environmentId: String(activeThread.environmentId),
          threadId: String(activeThread.id),
        };
        thread.push({
          key: "linkThreads",
          kind: "action",
          title: gt`Link with…`,
          searchTerms: ["link", "threads", "group", "peer", "assign", "collaborate"],
          run: () => navigation.navigate("ThreadLinkPicker", params),
        });
      }
      if (canCopy) {
        const params = {
          environmentId: String(activeThreadRef.environmentId),
          threadId: String(activeThreadRef.threadId),
        };
        thread.push({
          key: "copyThread",
          kind: "action",
          title: gt`Copy to another environment…`,
          searchTerms: ["copy", "duplicate", "fork", "environment", "machine", "another"],
          run: () => navigation.navigate("ThreadCopy", params),
        });
      }
    }
    return { settings, thread };
  }, [
    gt,
    m,
    navigation,
    openPersonalAgent,
    activeThreadRef,
    activeThread,
    canShare,
    ask,
    link,
    canCopy,
    chatEnabled,
    inboxOffered,
    pluginsOn,
    selectTab,
  ]);
}
