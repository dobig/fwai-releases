import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { RelaySharedThread } from "@t3tools/contracts/relay";
import { AsyncResult } from "effect/reactivity";
import { memo, useEffect } from "react";
import { useNavigation } from "@react-navigation/native";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { RowPressable } from "../../components/ui/RowPressable";
import { cn } from "../../lib/cn";
import { useAppActive } from "../../lib/appState";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { sharedThreads } from "../../state/sharing";
import { useAtomCommand } from "../../state/use-atom-command";
import { openSettings } from "../settings/settings-navigation";
import { useColleagueName } from "../cloud/fwaiAccount";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { ColleagueAvatar } from "./ColleagueAvatar";
import { ThreadListSectionDivider, type ThreadListShelfHeaderProps } from "./thread-list-items";

type Pane = "screen" | "sidebar";

function SharedThreadRow(props: { readonly thread: RelaySharedThread; readonly pane: Pane }) {
  const { thread } = props;
  const ownerName = useColleagueName(thread.ownerSub);
  const sidebar = props.pane === "sidebar";
  const open = useAtomCommand(sharedThreads.open, { reportFailure: false });
  const selectDetail = useSelectWorkspaceDetail();
  const handlePress = async () => {
    const result = await open({
      environmentId: thread.environmentId,
      label: `${ownerName}'s environment`,
    });
    if (result._tag !== "Success") {
      const error = squashAtomCommandFailure(result);
      Dialog.alert(
        "Could not open the shared thread",
        error instanceof Error ? error.message : "Try again.",
      );
      return;
    }
    selectDetail({
      name: "Thread",
      params: { environmentId: String(thread.environmentId), threadId: thread.threadId },
    });
  };
  return (
    <RowPressable
      accessibilityRole="button"
      accessibilityLabel={`${thread.title}, shared by ${ownerName}${thread.online ? "" : ", owner offline"}`}
      className={cn(sidebar ? "rounded-xl px-3 py-2" : "px-5 py-2.5")}
      onPress={() => void handlePress()}
    >
      <Text
        className={cn(
          "font-t3-medium text-base",
          sidebar ? "text-drawer-foreground" : "text-foreground",
        )}
        numberOfLines={1}
      >
        {thread.title}
      </Text>
      <View className="mt-0.5 flex-row items-center gap-1.5">
        <ColleagueAvatar userId={thread.ownerSub} name={ownerName} />
        <Text
          className={cn(
            "min-w-0 shrink text-xs",
            sidebar ? "text-drawer-foreground-muted" : "text-foreground-muted",
          )}
          numberOfLines={1}
        >
          {thread.online ? ownerName : `${ownerName} · Owner offline`}
        </Text>
      </View>
    </RowPressable>
  );
}

type SharedThreadGroup = "shared-with-me" | "team";

function SharedThreadSection(props: {
  readonly group: SharedThreadGroup;
  readonly label: string;
  readonly threads: ReadonlyArray<RelaySharedThread>;
  readonly pane: Pane;
}) {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const loaded = AsyncResult.isSuccess(preferences);
  const expanded =
    !loaded || !(preferences.value.threadListCollapsedSharedGroups ?? []).includes(props.group);
  if (props.threads.length === 0) return null;
  // Transforms read optimistic state so same-frame presses toggle twice.
  const toggle = () =>
    void savePreferences({
      transform: (current) => {
        const collapsed = current.threadListCollapsedSharedGroups ?? [];
        return {
          threadListCollapsedSharedGroups: collapsed.includes(props.group)
            ? collapsed.filter((group) => group !== props.group)
            : [...collapsed, props.group],
        };
      },
    });
  return (
    <View>
      <ThreadListGroupHeader
        label={props.label}
        count={props.threads.length}
        expanded={expanded}
        disabled={!loaded}
        onToggle={toggle}
        pane={props.pane}
      />
      {expanded
        ? props.threads.map((thread) => (
            <SharedThreadRow
              key={`${thread.environmentId}:${thread.threadId}`}
              thread={thread}
              pane={props.pane}
            />
          ))
        : null}
    </View>
  );
}

/** For org owners: how many whole-organization shares wait on a decision; opens Settings → Sharing. */
function OrgShareRequestsNotice(props: { readonly count: number; readonly pane: Pane }) {
  const navigation = useNavigation();
  if (props.count === 0) return null;
  const sidebar = props.pane === "sidebar";
  const label = `${props.count} share request${props.count === 1 ? "" : "s"} waiting`;
  return (
    <View>
      <ThreadListSectionDivider label="Share requests" pane={props.pane} />
      <RowPressable
        accessibilityRole="button"
        accessibilityLabel={`${label}. Review in Settings, Sharing.`}
        className={cn(
          "flex-row items-center gap-2",
          sidebar ? "rounded-xl px-3 py-2" : "px-5 py-2.5",
        )}
        onPress={() => openSettings(navigation, "SettingsSharing")}
      >
        <View className="min-w-5 items-center rounded-full bg-primary px-1.5 py-0.5">
          <Text className="font-t3-medium text-xs text-primary-foreground">
            {props.count > 9 ? "9+" : props.count}
          </Text>
        </View>
        <Text
          className={cn(
            "min-w-0 shrink text-xs",
            sidebar ? "text-drawer-foreground-muted" : "text-foreground-muted",
          )}
          numberOfLines={2}
        >
          Review in Settings → Sharing
        </Text>
      </RowPressable>
    </View>
  );
}

/** "Shared with me" and "Team": threads colleagues shared with this account (#20). */
export function SharedThreadSections(props: { readonly pane: Pane }) {
  const groups = useAtomValue(sharedThreads.groupsAtom);
  const pendingRequests = useAtomValue(sharedThreads.pendingOrgShareRequestCountAtom);
  const refresh = useAtomCommand(sharedThreads.refreshOnForeground, { reportFailure: false });
  const appActive = useAppActive();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reads the relay's shared-thread list when it comes on screen (the message channel reads it on that wake itself); the runtime's push channel keeps it current.
  useEffect(() => {
    if (appActive) void refresh();
  }, [appActive, refresh]);

  if (groups.sharedWithMe.length === 0 && groups.team.length === 0 && pendingRequests === 0) {
    return null;
  }
  return (
    <View className="pb-2">
      <OrgShareRequestsNotice count={pendingRequests} pane={props.pane} />
      <SharedThreadSection
        group="shared-with-me"
        label="Shared with me"
        threads={groups.sharedWithMe}
        pane={props.pane}
      />
      <SharedThreadSection group="team" label="Team" threads={groups.team} pane={props.pane} />
    </View>
  );
}

const ThreadListGroupHeader = memo(function ThreadListGroupHeader(
  props: ThreadListShelfHeaderProps & { readonly label: string },
) {
  const sidebarPane = props.pane === "sidebar";
  const textToneClassName = sidebarPane ? "text-drawer-foreground-muted" : "text-foreground-muted";
  return (
    <Pressable
      accessibilityHint={`${props.expanded ? "Collapses" : "Expands"} ${props.label}.`}
      accessibilityLabel={`${props.label}, ${props.count} ${props.count === 1 ? "thread" : "threads"}`}
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled, expanded: props.expanded }}
      className={cn("mt-2 min-h-8 flex-row items-center gap-2", sidebarPane ? "px-3" : "px-5")}
      disabled={props.disabled}
      onPress={props.onToggle}
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      <Text
        className={cn("min-w-0 flex-1 text-xs font-t3-medium", textToneClassName)}
        numberOfLines={1}
      >
        {props.label}
      </Text>
      <Text className={cn("shrink-0 text-xs tabular-nums", textToneClassName)}>{props.count}</Text>
      <SymbolView
        name="chevron.down"
        size={12}
        tintColorClassName={
          sidebarPane ? "accent-drawer-foreground-muted" : "accent-foreground-muted"
        }
        type="monochrome"
        style={{ transform: [{ rotate: props.expanded ? "0deg" : "-90deg" }] }}
      />
    </Pressable>
  );
});
