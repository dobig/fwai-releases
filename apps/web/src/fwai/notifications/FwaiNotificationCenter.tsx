// fwai: the notification center (dobig/fwai_code#473), mounted in the sidebar's icon row. Its items
// come from the account's cloud environment, every computer's, each labelled with its computer.
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  type FwaiNotificationEmptyReason,
  infoRefs,
  isUnread,
  notificationBadgeCount,
  notificationRef,
  unreadRefs,
} from "@t3tools/client-runtime/state/fwai-notifications";
import type {
  EnvironmentId,
  FwaiNotificationComputer,
  FwaiNotificationEntry,
  FwaiNotificationSubject,
} from "@t3tools/contracts";
import { BellIcon, XIcon } from "lucide-react";
import { plural, part, T, useGT } from "gt-react";
import { useEffect, useState } from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../../components/ui/popover";
import { SidebarMenuButton, SidebarMenuItem, useSidebar } from "../../components/ui/sidebar";
import { toastManager } from "../../components/ui/toast";
import { useClientSettings } from "../../hooks/useSettings";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { FwaiGroupApprovals } from "../confirmCards/FwaiGroupApprovals";
import { fwaiGroupApprovalsAtom } from "../confirmCards/groupApprovalsState";
import { desktopSyncAtom, desktopSyncBridge, openSyncDialog } from "../sync/desktopSyncState";
import { confirmSync, errorText } from "../sync/syncCopy";
import {
  cloudNotificationActions,
  listenForDesktopNotificationRequests,
  type NotificationActions,
  notificationCenterAtom,
  notificationCenterViewAtom,
} from "./notificationCenterState";

// The confirmation dialog takes focus and clicks outside the list; the list stays open behind it.
let confirming = 0;

/**
 * The bell, its count, and the list; on a desktop, wherever a cloud environment is connected, and
 * whenever a group AI waits for this account's approval.
 */
export function FwaiNotificationBell(props: { readonly actions?: NotificationActions }) {
  const view = useAtomValue(notificationCenterViewAtom);
  const approvals = useAtomValue(fwaiGroupApprovalsAtom);
  if (desktopSyncBridge() === null && view.environmentId === null && approvals.length === 0) {
    return null;
  }
  return <NotificationBell actions={props.actions ?? cloudNotificationActions} />;
}

function NotificationBell({ actions }: { readonly actions: NotificationActions }) {
  const gt = useGT();
  const view = useAtomValue(notificationCenterViewAtom);
  const { items, computers, environmentId } = view;
  const center = useAtomValue(notificationCenterAtom);
  const setCenter = useAtomSet(notificationCenterAtom);
  const setNotificationCenterOpen = (open: boolean) => setCenter({ open, focusId: null });
  const { isMobile, setOpen, setOpenMobile } = useSidebar();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the desktop's notifications and tray menu ask for the list over IPC
  useEffect(
    () =>
      listenForDesktopNotificationRequests((itemId) => {
        setCenter({ open: true, focusId: itemId });
        if (isMobile) setOpenMobile(true);
        else setOpen(true);
      }),
    [isMobile, setCenter, setOpen, setOpenMobile],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the bell goes with its last approval, answered here or on another device; the next one must not find the list still open
  useEffect(() => () => setCenter({ open: false, focusId: null }), [setCenter]);

  const approvals = useAtomValue(fwaiGroupApprovalsAtom);
  const count = notificationBadgeCount(items) + approvals.length;
  const onOpenChange = (open: boolean) => {
    if (!open && confirming > 0) return;
    // Info items count as read once the list that showed them closes, on every device.
    if (!open && environmentId !== null) void actions.markRead(environmentId, unreadRefs(items));
    setNotificationCenterOpen(open);
  };
  const label = gt`Notifications`;

  return (
    <SidebarMenuItem className="relative shrink-0">
      <Popover open={center.open} onOpenChange={onOpenChange}>
        <PopoverTrigger render={<SidebarMenuButton aria-label={label} title={label} size="icon" />}>
          <BellIcon />
        </PopoverTrigger>
        <PopoverPopup side="top" align="start" width="lg" padding="none">
          <div className="flex max-h-[min(32rem,70vh)] w-full flex-col">
            <div className="flex items-center justify-between gap-2 border-b px-4 py-2">
              <h2 className="text-sm font-medium">
                <T>Notifications</T>
              </h2>
              {environmentId !== null && items.some((item) => item.kind === "info") ? (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => void actions.clear(environmentId, infoRefs(items))}
                >
                  <T>Clear all</T>
                </Button>
              ) : null}
            </div>
            <div className="flex min-h-0 flex-col overflow-y-auto">
              <FwaiGroupApprovals
                approvals={approvals}
                onOpen={() => setNotificationCenterOpen(false)}
              />
              {items.length === 0 || environmentId === null ? (
                approvals.length > 0 ? null : (
                  <EmptyNotifications reason={view.empty ?? "nothing"} />
                )
              ) : (
                <ul className="flex flex-col">
                  {items.map((item) => (
                    <NotificationRow
                      key={`${item.deviceId}/${item.id}`}
                      environmentId={environmentId}
                      act={actions.act}
                      item={item}
                      computer={computers.get(item.deviceId)}
                      focused={item.id === center.focusId}
                      onClear={() => void actions.clear(environmentId, [notificationRef(item)])}
                    />
                  ))}
                </ul>
              )}
            </div>
          </div>
        </PopoverPopup>
      </Popover>
      {count > 0 ? (
        <span className="pointer-events-none absolute -top-0.5 -right-0.5 flex">
          <Badge
            size="sm"
            variant={
              approvals.length > 0 || items.some((item) => item.kind === "action")
                ? "warning"
                : "default"
            }
          >
            {count > 9 ? "9+" : count}
          </Badge>
        </span>
      ) : null}
    </SidebarMenuItem>
  );
}

function EmptyNotifications({ reason }: { readonly reason: FwaiNotificationEmptyReason }) {
  return (
    <p className="px-4 py-6 text-center text-sm text-muted-foreground">
      {reason === "loading" ? (
        <T>Loading notifications…</T>
      ) : reason === "no-cloud-environment" ? (
        <T>
          Notifications from your computers appear here once your cloud environment is connected.
        </T>
      ) : reason === "no-cloud-sync" ? (
        <T>No computer syncs a folder with your cloud environment yet.</T>
      ) : (
        <T>Nothing needs your attention.</T>
      )}
    </p>
  );
}

function NotificationRow(props: {
  readonly environmentId: EnvironmentId;
  readonly act: NotificationActions["act"];
  readonly item: FwaiNotificationEntry;
  readonly computer: FwaiNotificationComputer | undefined;
  readonly focused: boolean;
  readonly onClear: () => void;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const desktopSync = useAtomValue(desktopSyncAtom);
  const { item, computer } = props;
  const { subject } = item;
  const unread = isUnread(item);
  const online = computer?.online === true;
  // The details dialog shows this desktop's own sync; other computers' folders are not here.
  const bindingId = "bindingId" in subject ? subject.bindingId : null;
  const ownFolder =
    bindingId !== null && desktopSync.views.some((view) => view.binding.id === bindingId);
  const setCenter = useAtomSet(notificationCenterAtom);
  const showDetails = () => {
    if (bindingId === null) return;
    setCenter({ open: false, focusId: null });
    openSyncDialog({ kind: "details", bindingId });
  };

  return (
    <li
      data-focused={props.focused || undefined}
      className="flex gap-2 border-b px-4 py-3 last:border-b-0 data-focused:bg-accent/60"
    >
      <span
        aria-hidden
        className={
          item.kind === "action"
            ? "mt-1.5 size-2 shrink-0 rounded-full bg-warning"
            : unread
              ? "mt-1.5 size-2 shrink-0 rounded-full bg-primary"
              : "mt-1.5 size-2 shrink-0"
        }
      />
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <p className="text-sm break-words">
          <NotificationText subject={subject} />
        </p>
        {subject.type === "sync-error" && subject.message !== null ? (
          <p className="text-xs break-words text-muted-foreground">{subject.message}</p>
        ) : null}
        <p className="text-xs text-muted-foreground">
          {computer === undefined
            ? formatDateTimeTimestamp(item.at, timestampFormat)
            : online
              ? gt`${{ computer: computer.name }} · ${{ time: formatDateTimeTimestamp(item.at, timestampFormat) }}`
              : gt`${{ computer: computer.name }} (offline) · ${{ time: formatDateTimeTimestamp(item.at, timestampFormat) }}`}
        </p>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {subject.type === "sync-deletions-held" ? (
            <HeldDeletionActions
              environmentId={props.environmentId}
              act={props.act}
              item={item}
              subject={subject}
              online={online}
            />
          ) : null}
          {ownFolder ? (
            <Button size="xs" variant="link" onClick={showDetails}>
              <T>Cloud sync details</T>
            </Button>
          ) : null}
        </div>
        {subject.type === "sync-deletions-held" && !online ? (
          <p className="text-xs text-muted-foreground">
            <T>This computer is offline. Open fwai on it to act on its folders.</T>
          </p>
        ) : null}
      </div>
      {item.kind === "info" ? (
        <Button
          size="icon-micro"
          variant="ghost"
          aria-label={gt`Clear`}
          title={gt`Clear`}
          onClick={props.onClear}
        >
          <XIcon />
        </Button>
      ) : null}
    </li>
  );
}

function HeldDeletionActions(props: {
  readonly environmentId: EnvironmentId;
  readonly act: NotificationActions["act"];
  readonly item: FwaiNotificationEntry;
  readonly subject: Extract<FwaiNotificationSubject, { type: "sync-deletions-held" }>;
  readonly online: boolean;
}) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const { deletions } = props.subject;
  const act = (action: "confirmDeletions" | "discardDeletions") => () =>
    props.act(props.environmentId, { ...notificationRef(props.item), action });
  const run = async (action: () => Promise<void>, failure: string) => {
    setBusy(true);
    const error = await action().then(
      () => null,
      (cause: unknown) => cause,
    );
    setBusy(false);
    if (error !== null) {
      toastManager.add({ type: "error", title: failure, description: await errorText(error) });
    }
  };
  return (
    <>
      <Button
        size="xs"
        variant="destructive-outline"
        disabled={busy || !props.online}
        onClick={() =>
          void (async () => {
            confirming += 1;
            const confirmed = await confirmSync(
              gt`Delete these ${{ count: deletions }} files in the cloud too? Cloud history keeps a copy.`,
              true,
            ).finally(() => {
              confirming -= 1;
            });
            if (confirmed) {
              await run(act("confirmDeletions"), gt`Could not confirm the deletions`);
            }
          })()
        }
      >
        <T>Delete in the cloud too</T>
      </Button>
      <Button
        size="xs"
        variant="outline"
        disabled={busy || !props.online}
        onClick={() => void run(act("discardDeletions"), gt`Could not bring the files back`)}
      >
        <T>Bring the files back</T>
      </Button>
    </>
  );
}

function NotificationText({ subject }: { readonly subject: FwaiNotificationSubject }) {
  const gt = useGT();
  if (subject.type === "cloud-environment-ready") return gt`Your cloud environment is ready`;
  const { folder } = subject;
  switch (subject.type) {
    case "sync-deletions-held":
      return gt`${{ folder }}: ${plural(
        { count: subject.deletions },
        {
          one: part`${{ count: subject.deletions }} file deleted at once, sync paused`,
          other: part`${{ count: subject.deletions }} files deleted at once, sync paused`,
        },
      )}`;
    case "sync-error":
      return gt`${{ folder }}: sync stopped with an error`;
    case "sync-conflict-resolved":
      return subject.winner === "local"
        ? subject.kept === true
          ? gt`${{ folder }}: ${{ path: subject.path }} changed on both sides; this computer's version was kept and the cloud's saved for restoring.`
          : gt`${{ folder }}: ${{ path: subject.path }} changed on both sides; this computer's version was kept.`
        : subject.savedAs !== null
          ? gt`${{ folder }}: ${{ path: subject.path }} changed on both sides; yours was saved as ${{ savedAs: subject.savedAs }}.`
          : subject.kept === true
            ? gt`${{ folder }}: ${{ path: subject.path }} changed on both sides; the cloud version was kept and yours saved for restoring.`
            : gt`${{ folder }}: ${{ path: subject.path }} changed on both sides; the cloud version was kept.`;
    case "sync-git-diverged":
      return gt`${{ folder }}: git history diverged; your branch tips were saved as ${{ branches: subject.branches.join(", ") || "-" }}.`;
    case "sync-deletions-resolved":
      return subject.outcome === "confirmed"
        ? gt`${{ folder }}: ${plural(
            { count: subject.deletions },
            {
              one: part`${{ count: subject.deletions }} deletion sent to the cloud.`,
              other: part`${{ count: subject.deletions }} deletions sent to the cloud.`,
            },
          )}`
        : gt`${{ folder }}: ${plural(
            { count: subject.deletions },
            {
              one: part`${{ count: subject.deletions }} deleted file brought back.`,
              other: part`${{ count: subject.deletions }} deleted files brought back.`,
            },
          )}`;
  }
}
