import { msg, part, plural, type Msg, useMessages } from "gt-react";
import {
  CirclePauseIcon,
  CloudAlertIcon,
  CloudCheckIcon,
  CloudOffIcon,
  CloudUploadIcon,
  GitBranchIcon,
  Trash2Icon,
  TriangleAlertIcon,
  type LucideIcon,
} from "lucide-react";

import { cn } from "~/lib/utils";
import { Badge } from "../../components/ui/badge";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import type { MessageResolver } from "../../i18n/messages";
import { SYNC_BADGE_TONE, type SyncBadge, type SyncBadgeKind } from "./syncStatus.logic";

const ICONS: Record<SyncBadgeKind, LucideIcon> = {
  error: CloudAlertIcon,
  deletions: Trash2Icon,
  conflicts: TriangleAlertIcon,
  paused: CirclePauseIcon,
  git: GitBranchIcon,
  reconnecting: CloudOffIcon,
  "initial-upload": CloudUploadIcon,
  pending: CloudUploadIcon,
  syncing: CloudUploadIcon,
  synced: CloudCheckIcon,
  unavailable: CloudOffIcon,
  "desktop-offline": CloudOffIcon,
  unconfirmed: CloudAlertIcon,
};

const ICON_CLASS: Record<(typeof SYNC_BADGE_TONE)[SyncBadgeKind], string> = {
  success: "text-success",
  info: "text-info",
  warning: "text-warning",
  error: "text-destructive",
  muted: "text-muted-foreground",
};

export function syncBadgeLabel(badge: SyncBadge, resolve: MessageResolver): string {
  const label: Msg | string = (() => {
    switch (badge.kind) {
      case "error":
        return msg({ context: "cloud sync state" })`Sync error`;
      case "deletions":
        return msg`${plural(
          { count: badge.count },
          {
            one: part`${{ count: badge.count }} deletion to confirm`,
            other: part`${{ count: badge.count }} deletions to confirm`,
          },
        )}`;
      case "conflicts":
        return msg`${plural(
          { count: badge.count },
          {
            one: part`${{ count: badge.count }} conflict`,
            other: part`${{ count: badge.count }} conflicts`,
          },
        )}`;
      case "paused":
        return msg({ context: "cloud sync state" })`Sync paused`;
      case "git":
        return msg`Waiting for git`;
      case "reconnecting":
        return msg({ context: "cloud sync state" })`Reconnecting`;
      case "initial-upload":
        return msg`First upload ${{ percent: badge.percent }}%`;
      case "pending":
        return msg`${plural(
          { count: badge.count },
          {
            one: part`${{ count: badge.count }} file to upload`,
            other: part`${{ count: badge.count }} files to upload`,
          },
        )}`;
      case "syncing":
        return msg({ context: "cloud sync state" })`Syncing`;
      case "synced":
        return msg({ context: "cloud sync state" })`Synced`;
      case "unavailable":
        return msg`Sync unavailable`;
      case "desktop-offline":
        return msg`Desktop offline`;
      case "unconfirmed":
        return msg`Local changes may be unsynced`;
    }
  })();
  return resolve(label);
}

/** The marker on a project row: an icon, its label read aloud and shown on hover. */
export function FwaiSyncBadgeIcon(props: {
  readonly badge: SyncBadge;
  readonly className?: string;
}) {
  const resolve = useMessages();
  const Icon = ICONS[props.badge.kind];
  const label = syncBadgeLabel(props.badge, resolve);
  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <span
          data-testid="fwai-sync-badge"
          data-sync-state={props.badge.kind}
          className={cn("inline-flex shrink-0", props.className)}
        />
      }
    >
      <Icon aria-hidden className={cn("size-3.5", ICON_CLASS[SYNC_BADGE_TONE[props.badge.kind]])} />
      <span className="sr-only">{label}</span>
    </SharedTooltipTrigger>
  );
}

const BADGE_VARIANT = {
  success: "success",
  info: "info",
  warning: "warning",
  error: "error",
  muted: "secondary",
} as const;

/** The marker with its words, for headers and details. */
export function FwaiSyncBadgeLabel(props: { readonly badge: SyncBadge }) {
  const resolve = useMessages();
  const Icon = ICONS[props.badge.kind];
  return (
    <Badge
      data-testid="fwai-sync-badge"
      data-sync-state={props.badge.kind}
      variant={BADGE_VARIANT[SYNC_BADGE_TONE[props.badge.kind]]}
    >
      <Icon aria-hidden />
      {syncBadgeLabel(props.badge, resolve)}
    </Badge>
  );
}
