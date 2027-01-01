// fwai: what the user can do with one of fwai Bot's jobs, the same in every menu it has.
import { isExampleJob } from "@t3tools/client-runtime/fwai/bot-jobs/exampleJobs";
import { JOB_COPY, jobErrorText, jobText } from "@t3tools/client-runtime/fwai/bot-jobs/jobCopy";
import { jobMenu, type JobMenuId } from "@t3tools/client-runtime/fwai/bot-jobs/jobMenu";
import { jobPlace, jobPlaceNow } from "@t3tools/client-runtime/fwai/bot-jobs/jobPlace";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type SideThreadOpenIntent,
  sideThreadOpenIntentOf,
} from "@t3tools/client-runtime/side-thread";
import {
  type EnvironmentId,
  type FwaiJobAction,
  type FwaiJobId,
  FwaiJobsError,
  type FwaiJobSummary,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react";
import {
  CirclePauseIcon,
  CircleSlashIcon,
  type LucideIcon,
  PanelTopOpenIcon,
  PlayIcon,
  SquareIcon,
  UnlinkIcon,
} from "lucide-react";
import type { KeyboardEvent, MouseEvent } from "react";

import { toastManager } from "../../components/ui/toast";
import { requestConfirmDialog } from "../../confirmDialog";
import { contextMenuSourceOf, openContextMenuFromKeyboard } from "../../contextMenuSource";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { openSideThread } from "../../lib/sideChatPane";
import { isMacPlatform, randomUUID } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readThreadShell } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { botJobs } from "./botJobsState";
import { useBotJobsView } from "./botJobsView";
import { watchForAct } from "./userActed";
import { showInWindow } from "./windowPlace";

const isJobsError = Schema.is(FwaiJobsError);

export type ApplyJobAction = (job: FwaiJobId, action: FwaiJobAction) => Promise<boolean>;

/** Changes a job and says why when that was not possible; resolves to whether it was made. */
export function useApplyJob(environmentId: EnvironmentId): ApplyJobAction {
  const m = useMessages();
  const apply = useAtomCommand(botJobs.apply, { reportFailure: false });
  return async (job, action) => {
    // Made up for the tour: it looks done, and nothing is sent.
    if (isExampleJob(job)) return true;
    const result = await apply({
      environmentId,
      input: { operationId: randomUUID(), job, action },
    });
    if (result._tag === "Success") return true;
    // Having seen it is no request of the user's, so nothing is said when it was not noted.
    if (action.type !== "seen" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: jobErrorText(isJobsError(error) ? error.reason : undefined, m),
      });
    }
    return false;
  };
}

/** Shows a job in full, or where it is talked about; either way the user has now seen it. */
export function useOpenJob(windowRef: ScopedThreadRef, canChange: boolean) {
  const { environmentId } = windowRef;
  const m = useMessages();
  const view = useOwnerWindow();
  const navigate = useNavigate();
  const apply = useApplyJob(environmentId);
  const seen = (job: FwaiJobSummary) => {
    if (canChange && job.unread === true) void apply(job.id, { type: "seen" });
  };
  const openThread = (threadId: ThreadId, intent: SideThreadOpenIntent) =>
    openSideThread({
      threadRef: scopeThreadRef(environmentId, threadId),
      panelRef: windowRef,
      intent,
      navigate: (ref) =>
        void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) }),
    });
  return {
    openThread,
    showDetails: (job: FwaiJobSummary) => {
      seen(job);
      useBotJobsView.setState({ open: { environmentId, job: job.id } });
    },
    /** Its owner's thread, or the Bot's window where it speaks of the job. */
    openPlace: async (job: FwaiJobSummary, intent: SideThreadOpenIntent) => {
      if (isExampleJob(job.id)) return;
      seen(job);
      const online =
        appAtomRegistry.get(environmentPresentations.connectionPhaseAtom(environmentId)) ===
        "connected";
      const user = watchForAct(view);
      const place = await jobPlaceNow(job, {
        hasMovedOn: user.hasActed,
        isListed: (threadId) => readThreadShell(scopeThreadRef(environmentId, threadId)) !== null,
        read: async () => (online ? botJobs.readNow(appAtomRegistry, environmentId, job.id) : null),
      }).finally(user.stop);
      if (place === null) return;
      if (place.kind === "owner") return openThread(place.threadId, intent);
      if (place.ownerGone) toastManager.add({ type: "info", title: m(JOB_COPY.ownerGone) });
      showInWindow(windowRef, place.messageId, navigate, view);
    },
  };
}

export interface JobMenuAction {
  readonly id: string;
  readonly label: string;
  readonly icon: LucideIcon;
  readonly destructive?: boolean;
  readonly disabled: boolean;
  readonly run: () => void;
}

const ICONS: Record<JobMenuId, LucideIcon> = {
  unchain: UnlinkIcon,
  reopen: PlayIcon,
  resume: PlayIcon,
  stop: SquareIcon,
  park: CirclePauseIcon,
  drop: CircleSlashIcon,
};

/** The first shows the job in full; the others change it. */
export function useJobMenu(windowRef: ScopedThreadRef, canChange: boolean) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId } = windowRef;
  const apply = useApplyJob(environmentId);
  const { showDetails } = useOpenJob(windowRef, canChange);

  const unchain = async (job: FwaiJobSummary) => {
    const jobs = appAtomRegistry.get(botJobs.listAtom(environmentId))?.jobs.values() ?? [];
    const other = [...jobs].find(({ chain, id }) => chain === job.chain && id !== job.id);
    if (!(await apply(job.id, { type: "unchain" }))) return;
    toastManager.add({
      type: "success",
      title: gt`Removed “${{ name: job.name }}” from its chain`,
      ...(other === undefined
        ? {}
        : {
            actionProps: {
              children: gt`Undo`,
              onClick: () => void apply(job.id, { type: "chain", to: other.id }),
            },
          }),
    });
  };
  const drop = async (job: FwaiJobSummary) => {
    const message = m(jobText.dropTitle(job.name));
    const confirmed =
      (await requestConfirmDialog(message, { variant: "destructive" })) ?? window.confirm(message);
    if (confirmed) void apply(job.id, { type: "close", as: "dropped" });
  };

  return (job: FwaiJobSummary): ReadonlyArray<JobMenuAction> => [
    {
      id: "details",
      label: m(JOB_COPY.showDetails),
      icon: PanelTopOpenIcon,
      disabled: false,
      run: () => showDetails(job),
    },
    ...jobMenu(job).map(({ id, label, action }) => ({
      id,
      label: m(label),
      icon: ICONS[id],
      destructive: id === "drop",
      disabled: !canChange,
      run: () =>
        void (id === "drop" ? drop(job) : id === "unchain" ? unchain(job) : apply(job.id, action)),
    })),
  ];
}

/**
 * A click opens the conversation: the owner's thread where a Lineage row's would, or the Bot's
 * window. With `details`, for what waits for the user, it opens the job in full. The menu is the
 * one behind the row's button, also from the keyboard.
 */
export function useJobTrigger(windowRef: ScopedThreadRef, canChange: boolean, details: boolean) {
  const trigger = useSideThreadTrigger();
  const { openPlace, showDetails } = useOpenJob(windowRef, canChange);
  const menu = useJobMenu(windowRef, canChange);
  return (job: FwaiJobSummary) => {
    const inPlace = details || jobPlace(job).kind === "window";
    const { onContextMenu: _theirs, ...open } = inPlace
      ? {
          onClick: (event: MouseEvent) =>
            details
              ? showDetails(job)
              : void openPlace(
                  job,
                  sideThreadOpenIntentOf(event, isMacPlatform(navigator.platform)),
                ),
          onContextMenu: undefined,
          onKeyDown: undefined,
        }
      : { onKeyDown: undefined, ...trigger((intent) => void openPlace(job, intent)) };
    return {
      ...open,
      onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
        openContextMenuFromKeyboard(event);
        if (!event.defaultPrevented) open.onKeyDown?.(event);
      },
      onContextMenu: (event: MouseEvent) => {
        const api = readLocalApi();
        if (!api) return;
        event.preventDefault();
        event.stopPropagation();
        const actions = menu(job);
        void api.contextMenu
          .show(
            actions.map(({ id, label, destructive = false, disabled }, index) => ({
              id,
              label,
              destructive,
              disabled,
              separatorBefore: index === 1,
            })),
            { x: event.clientX, y: event.clientY },
            contextMenuSourceOf(event),
          )
          .then((picked) => actions.find(({ id }) => id === picked)?.run());
      },
    };
  };
}
