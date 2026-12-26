// fwai: the Inbox tab, the phone's notification center (dobig/fwai_code#473). Its items come from
// the account's cloud environment, every computer's, each labelled with its computer. Rows follow
// the Pull requests list (features/pull-requests/PullRequestListRow.tsx).
import { useAtomValue } from "@effect/atom-react";
import {
  type FwaiNotificationEmptyReason,
  infoRefs,
  isUnread,
  notificationRef,
  unreadRefs,
} from "@t3tools/client-runtime/state/fwai-notifications";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  FWAI_NOTIFICATION_CLOUD_DEVICE_ID,
  type EnvironmentId,
  type FwaiNotificationEntry,
  type FwaiNotificationRef,
  type FwaiNotificationSubject,
} from "@t3tools/contracts";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { use, useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import type { AppSymbolName } from "../../components/ui/AppSymbol";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SettingsScreen } from "../../features/settings/components/SettingsScreen";
import { cn } from "../../lib/cn";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { appAtomRegistry } from "../../state/atom-registry";
import { useAtomCommand } from "../../state/use-atom-command";
import { fwaiGroupApprovalsAtom } from "../confirmCards/confirmCardsState";
import { FwaiInboxApprovals } from "./FwaiInboxApprovals";
import { FWAI_INBOX_TAB_LABEL } from "./inboxCopy";
import {
  inboxComputerOnline,
  inboxItemKey,
  inboxSections,
  type InboxSectionKey,
} from "./inboxRows";
import { fwaiNotifications, inboxViewAtom } from "./inboxState";

const QUIET = { reportFailure: false } as const;

type GT = ReturnType<typeof useGT>;

export function FwaiInboxTab() {
  const gt = useGT();
  const m = useMessages();
  const view = useAtomValue(inboxViewAtom);
  const approvals = useAtomValue(fwaiGroupApprovalsAtom);
  const { items, computers, environmentId } = view;
  const notifications = items.length > 0 && environmentId !== null;
  const clear = useAtomCommand(fwaiNotifications.clear, QUIET);
  const clearItems = (refs: ReadonlyArray<FwaiNotificationRef>) => {
    if (environmentId !== null && refs.length > 0)
      void clear({ environmentId, input: { items: refs } });
  };
  useReadWhenLeft();

  return (
    <SettingsScreen
      title={m(FWAI_INBOX_TAB_LABEL)}
      workspaceRoot
      actions={
        items.some((item) => item.kind === "info")
          ? [
              {
                accessibilityLabel: gt`Clear all`,
                icon: "trash",
                onPress: () => clearItems(infoRefs(items)),
              },
            ]
          : undefined
      }
    >
      {!notifications && approvals.length === 0 ? (
        <ScreenScrollView
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="flex-grow justify-center px-8"
          className="flex-1"
        >
          <InboxEmpty reason={view.empty ?? "nothing"} />
        </ScreenScrollView>
      ) : (
        <ScreenScrollView
          contentInsetAdjustmentBehavior="automatic"
          className="flex-1"
          contentContainerClassName="pb-6"
        >
          <FwaiInboxApprovals approvals={approvals} />
          {environmentId === null
            ? null
            : inboxSections(items).map((section) => (
                <View key={section.key}>
                  {section.headed ? <InboxSectionHeading section={section.key} /> : null}
                  {section.items.map((item) => {
                    const computer = computers.get(item.deviceId);
                    return (
                      <InboxRow
                        key={inboxItemKey(item)}
                        item={item}
                        environmentId={environmentId}
                        computerName={computer?.name ?? null}
                        online={inboxComputerOnline(computers, item)}
                        onClear={() => clearItems([notificationRef(item)])}
                      />
                    );
                  })}
                </View>
              ))}
        </ScreenScrollView>
      )}
    </SettingsScreen>
  );
}

function InboxSectionHeading(props: { readonly section: InboxSectionKey }) {
  const gt = useGT();
  return (
    <Text
      accessibilityRole="header"
      textRole="footnote"
      className="px-4 pt-5 pb-1 font-t3-medium text-foreground-muted"
    >
      {props.section === "attention"
        ? gt({ context: "Inbox section heading, items the user must act on" })`Needs attention`
        : gt({ context: "Inbox section heading, older notifications" })`Earlier`}
    </Text>
  );
}

function InboxEmpty({ reason }: { readonly reason: FwaiNotificationEmptyReason }) {
  const gt = useGT();
  switch (reason) {
    case "loading":
      return (
        <EmptyState
          variant="plain"
          title={gt`Loading notifications…`}
          detail={gt`Reading your computers' notifications from the cloud environment.`}
        />
      );
    case "no-cloud-environment":
      return (
        <EmptyState
          variant="plain"
          title={gt`No cloud environment connected`}
          detail={gt`Notifications from your computers appear here once your cloud environment is connected.`}
        />
      );
    case "no-cloud-sync":
      return (
        <EmptyState
          variant="plain"
          title={gt`Nothing needs your attention.`}
          detail={gt`No computer syncs a folder with your cloud environment yet.`}
        />
      );
    case "nothing":
      return (
        <EmptyState
          variant="plain"
          title={gt`Nothing needs your attention.`}
          detail={gt`Cloud sync on your computers reports here when it needs you.`}
        />
      );
  }
}

/** Info items count as read once the user leaves the Inbox that showed them, on every device. */
function useReadWhenLeft() {
  const active = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  const shown = useRef(false);
  const markRead = useAtomCommand(fwaiNotifications.markRead, QUIET);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the tab's visibility is native; leaving it marks what it showed read in the cloud
  useEffect(() => {
    if (active) {
      shown.current = true;
      return;
    }
    if (!shown.current) return;
    shown.current = false;
    const { environmentId, items } = appAtomRegistry.get(inboxViewAtom);
    const refs = unreadRefs(items);
    if (environmentId !== null && refs.length > 0) {
      void markRead({ environmentId, input: { items: refs } });
    }
  }, [active, markRead]);
}

function InboxRow(props: {
  readonly item: FwaiNotificationEntry;
  readonly environmentId: EnvironmentId;
  readonly computerName: string | null;
  readonly online: boolean;
  readonly onClear: () => void;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const { item, online } = props;
  const { subject } = item;
  const unread = isUnread(item);
  const glyph = subjectGlyph(subject);
  const title = subjectTitle(subject, gt);
  const detail = subjectDetail(subject, gt);
  // Items the cloud environment adds about itself belong to no computer.
  const ownItem = item.deviceId === FWAI_NOTIFICATION_CLOUD_DEVICE_ID;
  const computerName = ownItem
    ? gt`Cloud environment`
    : (props.computerName ?? gt`Unknown computer`);
  const offlineLabel = gt({ context: "a computer's connection status" })`Offline`;

  const body = (
    <>
      <View className="self-start pt-2.5">
        <SymbolView name={glyph.icon} size={20} tintColorClassName={glyph.tint} />
      </View>
      <View className="min-w-0 flex-1 gap-1 border-b border-border-subtle py-2.5">
        <View className="flex-row items-center gap-1.5">
          <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
            {computerName}
            {"folder" in subject ? (
              <Text className="text-foreground-tertiary"> · {subject.folder}</Text>
            ) : null}
          </Text>
          {online || ownItem ? null : (
            <View className="flex-row items-center gap-1">
              <SymbolView name="wifi.slash" size={11} tintColorClassName="accent-icon-muted" />
              <Text className="text-2xs text-foreground-tertiary">{offlineLabel}</Text>
            </View>
          )}
          <Text className="text-2xs tabular-nums text-foreground-tertiary">
            <RelativeTime timestamp={item.at} />
          </Text>
          {unread ? (
            <View
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              className="size-2 rounded-full bg-adaptive-emerald-600-400"
            />
          ) : null}
        </View>
        <Text
          className={cn(
            "text-base leading-5 text-foreground",
            unread || item.kind === "action" ? "font-t3-semibold" : "font-t3-medium",
          )}
          numberOfLines={expanded ? undefined : 2}
        >
          {title}
        </Text>
        {detail === null ? null : (
          <Text
            selectable={expanded}
            className="text-sm text-foreground-muted"
            numberOfLines={expanded ? undefined : 2}
          >
            {detail}
          </Text>
        )}
        {subject.type === "sync-deletions-held" ? (
          <HeldDeletionActions
            environmentId={props.environmentId}
            item={item}
            subject={subject}
            computerName={computerName}
            online={online}
          />
        ) : null}
      </View>
    </>
  );

  const label = [
    title,
    detail,
    computerName,
    online ? null : offlineLabel,
    unread ? gt({ context: "a notification not yet seen" })`Unread` : null,
  ]
    .filter((part) => part !== null)
    .join(", ");

  if (item.kind === "action") {
    return <View className="flex-row gap-3 px-4">{body}</View>;
  }
  return (
    <Menu
      shouldOpenOnLongPress
      title={title}
      actions={[{ id: "clear", title: gt`Clear`, image: "xmark" }]}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === "clear") props.onClear();
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ expanded }}
        accessibilityHint={gt`Double tap to show all of it. Touch and hold to clear.`}
        accessibilityActions={[{ name: "clear", label: gt`Clear` }]}
        onAccessibilityAction={(event) => {
          if (event.nativeEvent.actionName === "clear") props.onClear();
        }}
        onPress={() => setExpanded((value) => !value)}
        className="flex-row gap-3 px-4 active:bg-row-hover"
      >
        {body}
      </Pressable>
    </Menu>
  );
}

function HeldDeletionActions(props: {
  readonly environmentId: EnvironmentId;
  readonly item: FwaiNotificationEntry;
  readonly subject: Extract<FwaiNotificationSubject, { type: "sync-deletions-held" }>;
  readonly computerName: string;
  readonly online: boolean;
}) {
  const gt = useGT();
  const [busy, setBusy] = useState<"confirm" | "discard" | null>(null);
  const act = useAtomCommand(fwaiNotifications.act, QUIET);
  const { deletions, folder } = props.subject;
  const run = async (kind: "confirm" | "discard", failure: string) => {
    setBusy(kind);
    const result = await act({
      environmentId: props.environmentId,
      input: {
        ...notificationRef(props.item),
        action: kind === "confirm" ? "confirmDeletions" : "discardDeletions",
      },
    });
    setBusy(null);
    if (result._tag === "Success") return;
    const cause = squashAtomCommandFailure(result);
    Dialog.alert(failure, cause instanceof Error ? cause.message : undefined);
  };
  const disabled = busy !== null || !props.online;
  return (
    <View className="gap-1.5 pt-1.5">
      <View className="flex-row flex-wrap gap-2">
        <Button
          size="compact"
          tone="danger"
          icon="trash"
          label={gt`Delete in the cloud too`}
          loading={busy === "confirm"}
          disabled={disabled}
          onPress={() =>
            Dialog.confirm({
              title: gt`${plural(
                { count: deletions },
                {
                  one: part`Delete ${{ count: deletions }} file in the cloud too?`,
                  other: part`Delete ${{ count: deletions }} files in the cloud too?`,
                },
              )}`,
              message: gt`They were deleted from ${{ folder }} on ${{ computer: props.computerName }}. Cloud history keeps a copy.`,
              confirmText: gt`Delete in the cloud too`,
              destructive: true,
              onConfirm: () => void run("confirm", gt`Could not confirm the deletions`),
            })
          }
        />
        <Button
          size="compact"
          icon="arrow.uturn.backward"
          label={gt`Bring the files back`}
          loading={busy === "discard"}
          disabled={disabled}
          onPress={() => void run("discard", gt`Could not bring the files back`)}
        />
      </View>
      {props.online ? null : (
        <Text textRole="footnote" className="text-foreground-muted">
          {gt`This computer is offline. Open fwai on it to act on its folders.`}
        </Text>
      )}
    </View>
  );
}

function subjectGlyph(subject: FwaiNotificationSubject): {
  readonly icon: AppSymbolName;
  readonly tint: string;
} {
  switch (subject.type) {
    case "sync-deletions-held":
      return { icon: "trash", tint: "accent-warning-foreground" };
    case "sync-error":
      return { icon: "exclamationmark.triangle", tint: "accent-danger-foreground" };
    case "sync-conflict-resolved":
      return { icon: "doc.on.doc", tint: "accent-adaptive-sky-600-400" };
    case "sync-git-diverged":
      return { icon: "arrow.triangle.branch", tint: "accent-adaptive-violet-600-400" };
    case "sync-deletions-resolved":
      return subject.outcome === "confirmed"
        ? { icon: "checkmark.circle", tint: "accent-adaptive-emerald-600-400" }
        : { icon: "arrow.uturn.backward", tint: "accent-adaptive-emerald-600-400" };
    case "cloud-environment-ready":
      return { icon: "cloud", tint: "accent-adaptive-emerald-600-400" };
  }
}

function subjectTitle(subject: FwaiNotificationSubject, gt: GT): string {
  switch (subject.type) {
    case "sync-deletions-held":
      return gt`${plural(
        { count: subject.deletions },
        {
          one: part`${{ count: subject.deletions }} file deleted at once`,
          other: part`${{ count: subject.deletions }} files deleted at once`,
        },
      )}`;
    case "sync-error":
      return gt`Sync stopped with an error`;
    case "sync-conflict-resolved":
      return gt`${{ path: subject.path }} changed on both sides`;
    case "sync-git-diverged":
      // An empty repo is the synced folder's own repository.
      return gt`Git history of ${{ repo: subject.repo === "" ? subject.folder : subject.repo }} diverged`;
    case "sync-deletions-resolved":
      return subject.outcome === "confirmed"
        ? gt`${plural(
            { count: subject.deletions },
            {
              one: part`${{ count: subject.deletions }} deletion sent to the cloud`,
              other: part`${{ count: subject.deletions }} deletions sent to the cloud`,
            },
          )}`
        : gt`${plural(
            { count: subject.deletions },
            {
              one: part`${{ count: subject.deletions }} deleted file brought back`,
              other: part`${{ count: subject.deletions }} deleted files brought back`,
            },
          )}`;
    case "cloud-environment-ready":
      return gt`Your cloud environment is ready`;
  }
}

function subjectDetail(subject: FwaiNotificationSubject, gt: GT): string | null {
  switch (subject.type) {
    case "sync-deletions-held":
      return gt`Sync is paused until you choose.`;
    case "sync-error":
      return subject.message;
    case "sync-conflict-resolved":
      return subject.winner === "local"
        ? subject.kept === true
          ? gt`The computer's version was kept; the cloud's was saved for restoring.`
          : gt`The computer's version was kept.`
        : subject.savedAs !== null
          ? gt`Yours was saved as ${{ savedAs: subject.savedAs }}.`
          : subject.kept === true
            ? gt`The cloud version was kept; yours was saved for restoring.`
            : gt`The cloud version was kept.`;
    case "sync-git-diverged":
      return gt`Your branch tips were saved as ${{ branches: subject.branches.join(", ") || "-" }}.`;
    case "sync-deletions-resolved":
      return null;
    case "cloud-environment-ready":
      return gt`It is connected and keeps working while your computers sleep.`;
  }
}
