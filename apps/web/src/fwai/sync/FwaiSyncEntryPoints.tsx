// fwai: where cloud sync shows up in upstream screens. Each export is mounted by a one-line hook.
import { useAtomValue } from "@effect/atom-react";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, FwaiSyncBindingSummary, ScopedThreadRef } from "@t3tools/contracts";
import { getMessages, msg, T, useGT, useMessages, Var } from "gt-react";
import type { MessageResolver } from "../../i18n/messages";

import { Button } from "../../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../components/ui/dialog";
import { SettingsRow, SettingsSection } from "../../components/settings/settingsLayout";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { useClientSettings } from "../../hooks/useSettings";
import { readLocalApi } from "../../localApi";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useProjects, useThreadShell } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useEnvironmentQuery } from "../../state/query";
import { isSharedEnvironmentAtom } from "../../state/sharing";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { FwaiSyncBadgeIcon, FwaiSyncBadgeLabel, syncBadgeLabel } from "./FwaiSyncBadge";
import { FwaiSyncBindDialog } from "./FwaiSyncBindDialog";
import { FwaiSyncDetailsDialog } from "./FwaiSyncDetailsDialog";
import {
  closeSyncDialog,
  desktopSyncAtom,
  desktopSyncBridge,
  desktopSyncControl,
  fwaiSyncEnvironment,
  openSyncDialog,
  syncDialogAtom,
} from "./desktopSyncState";
import {
  bindingMatchesProject,
  mostUrgentBadge,
  summaryBadgeOf,
  summaryMatchesProject,
  syncBadgeOf,
  type SyncProjectRef,
} from "./syncStatus.logic";

export function FwaiSyncDialogHost() {
  const request = useAtomValue(syncDialogAtom);
  const state = useAtomValue(desktopSyncAtom);
  const sync = desktopSyncControl();
  if (request === null) return null;
  if (request.kind === "remote") {
    return <FwaiSyncRemoteDialog {...request} onClose={closeSyncDialog} />;
  }
  if (sync === null) return null;
  if (request.kind === "bind") {
    return (
      <FwaiSyncBindDialog
        key="bind"
        sync={sync}
        {...(request.localPath === undefined ? {} : { localPath: request.localPath })}
        {...(request.environmentId === undefined ? {} : { environmentId: request.environmentId })}
        {...(request.projectId === undefined ? {} : { projectId: request.projectId })}
        onClose={closeSyncDialog}
      />
    );
  }
  const view = state.views.find((candidate) => candidate.binding.id === request.bindingId);
  if (view === undefined) return null;
  return (
    <FwaiSyncDetailsDialog
      key={view.binding.id}
      sync={sync}
      view={view}
      events={state.events}
      onClose={closeSyncDialog}
    />
  );
}

/** A binding as the environment knows it: no live state and no actions. */
function FwaiSyncRemoteDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly bindingId: string;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const summaries = useEnvironmentQuery(
    fwaiSyncEnvironment.bindings({ environmentId: props.environmentId, input: {} }),
    useMessages(),
  ).data;
  const summary = summaries?.find((candidate) => candidate.bindingId === props.bindingId) ?? null;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle>
              <T>Cloud sync</T>
            </DialogTitle>
            {summary === null ? null : <FwaiSyncBadgeLabel badge={summaryBadgeOf(summary)} />}
          </div>
          {summary === null ? null : (
            <DialogDescription className="break-all">{summary.remotePath}</DialogDescription>
          )}
        </DialogHeader>
        <DialogPanel>
          {summary === null ? (
            <p className="text-muted-foreground text-sm">
              <T>This folder is no longer synced.</T>
            </p>
          ) : (
            <div className="flex flex-col gap-3 text-sm">
              <p>
                {summary.online ? (
                  <T>The desktop that syncs this folder is connected.</T>
                ) : (
                  <T>
                    The desktop that syncs this folder was last connected{" "}
                    <Var>{formatDateTimeTimestamp(summary.lastSeenAt, timestampFormat)}</Var>.
                    Changes made on it since then reach the cloud when it is back.
                  </T>
                )}
              </p>
              {summary.lastFlush !== null && summary.lastFlush.outcome !== "flushed" ? (
                <p className="text-warning-foreground">
                  <T>
                    Before the last agent turn, the desktop could not confirm that every local
                    change had reached the cloud.
                  </T>
                </p>
              ) : null}
              <p className="text-muted-foreground">
                <T>
                  Pause, conflicts and history are managed in the desktop app that syncs this
                  folder.
                </T>
              </p>
            </div>
          )}
        </DialogPanel>
        <DialogFooter>
          <Button size="sm" variant="outline" onClick={props.onClose}>
            {gt({ context: "button, closes a dialog" })`Close`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function useMatchingViews(projects: ReadonlyArray<SyncProjectRef>) {
  const state = useAtomValue(desktopSyncAtom);
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  return state.views.filter((view) =>
    projects.some((project) => bindingMatchesProject(view.binding, project, localEnvironmentId)),
  );
}

interface SyncProjectGroup {
  readonly memberProjects: ReadonlyArray<SyncProjectRef>;
}

/**
 * The marker on a sidebar project row: the live state on the desktop holding the binding,
 * otherwise what the cloud environment knows (read-only).
 *
 * `reserve`: a boring-sidebar folder row widens its new-thread slot on hover; the marker keeps
 * that width beside it until then, so it stays put under the pointer and its tooltip.
 */
export function FwaiSyncProjectRowBadge(props: {
  readonly group: SyncProjectGroup | null;
  readonly reserve?: boolean;
}) {
  const projects = props.group?.memberProjects ?? [];
  const views = useMatchingViews(projects);
  const desktop = useAtomValue(desktopSyncAtom).available;
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const remote =
    views.length > 0
      ? null
      : (projects.find((project) => !desktop || project.environmentId !== localEnvironmentId) ??
        null);
  const summaries = useSummaries(remote === null ? null : remote.environmentId);
  const badge =
    mostUrgentBadge(views.map(syncBadgeOf)) ??
    mostUrgentBadge(
      remote === null
        ? []
        : summaries.filter((summary) => summaryMatchesProject(summary, remote)).map(summaryBadgeOf),
    );
  if (badge === null) return null;
  return (
    <FwaiSyncBadgeIcon
      badge={badge}
      {...(props.reserve
        ? {
            className:
              "pointer-fine:mr-6.5 group-hover/project-folder:mr-0 group-has-[[data-sidebar-action-for]:focus]/project-folder:mr-0",
          }
        : {})}
    />
  );
}

/**
 * Bindings desktops registered in a cloud environment. The desktop never asks its own server; a
 * browser opened on the cloud environment itself has it as its local one and does ask.
 */
function useSummaries(environmentId: EnvironmentId | null) {
  const shared = useAtomValue(isSharedEnvironmentAtom(environmentId ?? ("" as EnvironmentId)));
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const ownDesktopServer = desktopSyncBridge() !== null && environmentId === localEnvironmentId;
  const query = useEnvironmentQuery(
    environmentId === null || shared || ownDesktopServer
      ? null
      : fwaiSyncEnvironment.bindings({ environmentId, input: {} }),
    useMessages(),
  );
  return query.data ?? [];
}

/**
 * The chip in a thread's header: this desktop's live state when it holds the binding, otherwise
 * what the environment knows (web, mobile, another desktop), read-only.
 */
export function FwaiSyncThreadChip(props: { readonly threadRef: ScopedThreadRef }) {
  const resolve = useMessages();
  const thread = useThreadShell(props.threadRef);
  const project =
    useProjects().find(
      (candidate) =>
        candidate.environmentId === props.threadRef.environmentId &&
        candidate.id === thread?.projectId,
    ) ?? null;
  const refs = project === null ? [] : [project];
  const views = useMatchingViews(refs);
  const summaries = useSummaries(project === null ? null : project.environmentId);
  const view = views[0];
  if (view !== undefined) {
    const badge = syncBadgeOf(view);
    return (
      <SyncChipButton
        label={syncBadgeLabel(badge, resolve)}
        onClick={() => openSyncDialog({ kind: "details", bindingId: view.binding.id })}
      >
        <FwaiSyncBadgeLabel badge={badge} />
      </SyncChipButton>
    );
  }
  const summary: FwaiSyncBindingSummary | undefined =
    project === null
      ? undefined
      : summaries.find((candidate) => summaryMatchesProject(candidate, project));
  if (summary === undefined || project === null) return null;
  const badge = summaryBadgeOf(summary);
  return (
    <SyncChipButton
      label={syncBadgeLabel(badge, resolve)}
      onClick={() =>
        openSyncDialog({
          kind: "remote",
          environmentId: project.environmentId,
          bindingId: summary.bindingId,
        })
      }
    >
      <FwaiSyncBadgeLabel badge={badge} />
    </SyncChipButton>
  );
}

function SyncChipButton(props: {
  readonly label: string;
  readonly onClick: () => void;
  readonly children: React.ReactNode;
}) {
  return (
    <Button
      size="xs"
      variant="ghost"
      data-testid="fwai-sync-chip"
      aria-label={props.label}
      onClick={props.onClick}
    >
      {props.children}
    </Button>
  );
}

/** Project settings: each binding of the project, and a way to add one on the desktop. */
export function FwaiProjectSyncSettings(props: {
  readonly projects: ReadonlyArray<SyncProjectRef>;
}) {
  const gt = useGT();
  const views = useMatchingViews(props.projects);
  const state = useAtomValue(desktopSyncAtom);
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const { environments } = useEnvironments();
  // Without the desktop, every project here may be a cloud one, the client's own included.
  const remote =
    props.projects.find(
      (project) => !state.available || project.environmentId !== localEnvironmentId,
    ) ?? null;
  const summaries = useSummaries(remote === null ? null : remote.environmentId).filter(
    (summary) =>
      remote !== null &&
      summaryMatchesProject(summary, remote) &&
      !views.some((view) => view.binding.id === summary.bindingId),
  );
  if (!state.available && summaries.length === 0) return null;
  const labelOf = (environmentId: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === environmentId)?.label ??
    environmentId;
  const local = props.projects.find((project) => project.environmentId === localEnvironmentId);
  return (
    <SettingsSection title={gt`Cloud sync`}>
      {views.map((view) => (
        <SettingsRow
          key={view.binding.id}
          title={
            <span className="flex items-center gap-2">
              <T>
                Synced with <Var>{labelOf(view.binding.environmentId)}</Var>
              </T>
              <FwaiSyncBadgeLabel badge={syncBadgeOf(view)} />
            </span>
          }
          description={`${view.binding.localPath} ↔ ${view.binding.remotePath}`}
          control={
            <Button
              size="sm"
              variant="outline"
              onClick={() => openSyncDialog({ kind: "details", bindingId: view.binding.id })}
            >
              <T>Details</T>
            </Button>
          }
        />
      ))}
      {summaries.map((summary) =>
        remote === null ? null : (
          <SettingsRow
            key={summary.bindingId}
            title={
              <span className="flex items-center gap-2">
                <T>Synced from a desktop</T>
                <FwaiSyncBadgeLabel badge={summaryBadgeOf(summary)} />
              </span>
            }
            description={summary.remotePath}
            control={
              <Button
                size="sm"
                variant="outline"
                onClick={() =>
                  openSyncDialog({
                    kind: "remote",
                    environmentId: remote.environmentId,
                    bindingId: summary.bindingId,
                  })
                }
              >
                <T>Details</T>
              </Button>
            }
          />
        ),
      )}
      {state.available && views.length === 0 ? (
        <SettingsRow
          title={gt`Sync a local folder to a cloud environment`}
          description={
            state.unavailableReason ??
            gt`Keep a folder on this computer in step with a cloud project, so agents can work on it while your computer is off.`
          }
          control={
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                openSyncDialog(
                  local !== undefined
                    ? { kind: "bind", localPath: local.workspaceRoot }
                    : remote !== null
                      ? { kind: "bind", environmentId: remote.environmentId, projectId: remote.id }
                      : { kind: "bind" },
                )
              }
            >
              <T>Set up</T>
            </Button>
          }
        />
      ) : null}
    </SettingsSection>
  );
}

const MENU_DETAILS = "fwai-sync:details";
const MENU_BIND = "fwai-sync:bind";

/**
 * The project menu's entry, read when the menu opens: the binding's details when the project
 * syncs, otherwise the way to start. Desktop only.
 */
export function fwaiSyncProjectMenuItems(
  projects: ReadonlyArray<SyncProjectRef>,
  m: MessageResolver,
) {
  if (desktopSyncBridge() === null) return [];
  const bound = boundView(projects);
  return [
    bound !== undefined
      ? { id: MENU_DETAILS, label: m(msg("Cloud sync…")), icon: "refresh-cw" }
      : { id: MENU_BIND, label: m(msg("Sync to a cloud environment…")), icon: "refresh-cw" },
  ];
}

/** True when the clicked id was ours. */
export function handleFwaiSyncProjectMenu(
  id: string,
  projects: ReadonlyArray<SyncProjectRef>,
): boolean {
  if (id === MENU_DETAILS) {
    const bound = boundView(projects);
    if (bound !== undefined) openSyncDialog({ kind: "details", bindingId: bound.binding.id });
    return true;
  }
  if (id === MENU_BIND) {
    const localEnvironmentId = appAtomRegistry.get(localEnvironmentIdAtom);
    const local = projects.find((project) => project.environmentId === localEnvironmentId);
    const remote = projects.find((project) => project.environmentId !== localEnvironmentId);
    openSyncDialog(
      local !== undefined
        ? { kind: "bind", localPath: local.workspaceRoot }
        : remote !== undefined
          ? { kind: "bind", environmentId: remote.environmentId, projectId: remote.id }
          : { kind: "bind" },
    );
    return true;
  }
  return false;
}

/**
 * Right click on a project in the default sidebar's project picker. Upstream opens project
 * settings straight away; a desktop that can sync offers that beside the sync entry instead.
 */
export function pickerMenu<G extends SyncProjectGroup>(
  event: React.MouseEvent<HTMLElement>,
  group: G,
  openProjectSettings: (event: React.MouseEvent<HTMLElement>, group: G) => void,
) {
  const api = readLocalApi();
  if (desktopSyncBridge() === null || api === undefined) {
    openProjectSettings(event, group);
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  const position = { x: event.clientX, y: event.clientY };
  void (async () => {
    const m = await getMessages();
    const items = fwaiSyncProjectMenuItems(group.memberProjects, m);
    const clicked = await settlePromise(() =>
      api.contextMenu.show(
        [
          { id: MENU_PROJECT_SETTINGS, label: m(msg("Project settings")), icon: "settings" },
          ...items,
        ],
        position,
        contextMenuSourceOf(event),
      ),
    );
    if (clicked._tag === "Failure") return;
    if (clicked.value === MENU_PROJECT_SETTINGS) {
      openProjectSettings(event, group);
      return;
    }
    handleFwaiSyncProjectMenu(clicked.value ?? "", group.memberProjects);
  })();
}

const MENU_PROJECT_SETTINGS = "fwai-sync:project-settings";

function boundView(projects: ReadonlyArray<SyncProjectRef>) {
  const localEnvironmentId = appAtomRegistry.get(localEnvironmentIdAtom);
  return appAtomRegistry
    .get(desktopSyncAtom)
    .views.find((view) =>
      projects.some((project) => bindingMatchesProject(view.binding, project, localEnvironmentId)),
    );
}
