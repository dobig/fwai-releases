import { useAtomValue } from "@effect/atom-react";
import { inferProjectTitleFromPath } from "@t3tools/client-runtime/state/projects";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { useState } from "react";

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
import { Input } from "../../components/ui/input";
import { Label } from "../../components/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { Spinner } from "../../components/ui/spinner";
import { toastManager } from "../../components/ui/toast";
import { newProjectId } from "../../lib/utils";
import { useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { projectEnvironment } from "../../state/projects";
import { isSharedEnvironmentAtom } from "../../state/sharing";
import { liveShellEnvironmentIdsAtom } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  desktopSyncAtom,
  fwaiSyncEnvironment,
  openSyncDialog,
  type FwaiSyncControl,
} from "./desktopSyncState";
import { errorText } from "./syncCopy";
import { defaultRemotePath } from "./syncStatus.logic";

const NEW_PROJECT = "new";
const DEFAULT_CLOUD_ROOT = "/workspace";

/**
 * Environments a local folder can sync into: the account's own (never one shared with it), live,
 * other than this computer's, where this client may write files.
 */
export const syncTargetsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> => {
  const local = get(localEnvironmentIdAtom);
  return [...get(liveShellEnvironmentIdsAtom)].filter(
    (environmentId) =>
      environmentId !== local &&
      !get(isSharedEnvironmentAtom(environmentId)) &&
      get(fwaiSyncEnvironment.restoreSnapshot.permissionAtom(environmentId)),
  );
}).pipe(Atom.withLabel("fwai-sync:targets"));

/** Picks a local folder, a cloud environment and a cloud project there, then binds them. */
export function FwaiSyncBindDialog(props: {
  readonly sync: FwaiSyncControl;
  readonly localPath?: string;
  readonly environmentId?: EnvironmentId;
  readonly projectId?: string;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { sync, onClose } = props;
  const targets = useAtomValue(syncTargetsAtom);
  const unavailableReason = useAtomValue(desktopSyncAtom).unavailableReason;
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const projects = useProjects();
  const { environments } = useEnvironments();
  const createProject = useAtomCommand(projectEnvironment.create, { reportFailure: false });
  const [localPath, setLocalPath] = useState(props.localPath ?? "");
  const [pickedEnvironment, setPickedEnvironment] = useState<EnvironmentId | null>(
    props.environmentId ?? null,
  );
  const [pickedProject, setPickedProject] = useState<string | null>(props.projectId ?? null);
  const [remotePathDraft, setRemotePathDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const labelOf = (environmentId: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === environmentId)?.label ??
    environmentId;
  const environmentId =
    pickedEnvironment !== null && targets.includes(pickedEnvironment)
      ? pickedEnvironment
      : (targets[0] ?? null);
  const cloudProjects = projects.filter(
    (project) =>
      project.environmentId === environmentId &&
      project.isScratch !== true &&
      project.archivedAt == null,
  );
  // The folder's own project here, if it has one, finds the same repository in the cloud.
  const localKey =
    projects.find(
      (project) =>
        project.environmentId === localEnvironmentId && project.workspaceRoot === localPath,
    )?.repositoryIdentity?.canonicalKey ?? null;
  const folderName = localPath === "" ? "" : inferProjectTitleFromPath(localPath);
  const suggested =
    cloudProjects.find(
      (project) => localKey !== null && project.repositoryIdentity?.canonicalKey === localKey,
    ) ?? cloudProjects.find((project) => folderName !== "" && project.title === folderName);
  const projectChoice =
    pickedProject !== null &&
    (pickedProject === NEW_PROJECT || cloudProjects.some((project) => project.id === pickedProject))
      ? pickedProject
      : (suggested?.id ?? NEW_PROJECT);
  const chosenProject = cloudProjects.find((project) => project.id === projectChoice) ?? null;
  const cloudRoot =
    environments.find((environment) => environment.environmentId === environmentId)?.serverConfig
      ?.newProjectsRoot ?? DEFAULT_CLOUD_ROOT;
  const remotePath =
    chosenProject?.workspaceRoot ??
    remotePathDraft ??
    (localPath === "" ? "" : defaultRemotePath(cloudRoot, localPath));
  const canSubmit =
    !busy &&
    unavailableReason === null &&
    localPath !== "" &&
    environmentId !== null &&
    remotePath.startsWith("/");

  const pickFolder = async () => {
    const picked = await window.desktopBridge?.pickFolder({ initialPath: localPath || null });
    if (picked) {
      setLocalPath(picked);
      setRemotePathDraft(null);
      setError(null);
    }
  };

  const submit = async () => {
    if (!canSubmit || environmentId === null) return;
    setBusy(true);
    setError(null);
    let remoteProjectId = chosenProject?.id;
    if (remoteProjectId === undefined) {
      const projectId = newProjectId();
      const created = await createProject({
        environmentId,
        input: {
          projectId,
          title: folderName || inferProjectTitleFromPath(remotePath),
          workspaceRoot: remotePath,
          createWorkspaceRootIfMissing: true,
          defaultModelSelection: null,
        },
      });
      if (created._tag === "Failure") {
        setBusy(false);
        setError(await errorText(squashAtomCommandFailure(created)));
        return;
      }
      remoteProjectId = projectId;
    }
    const outcome = await sync
      .createBinding({ localPath, environmentId, remoteProjectId, remotePath })
      .then(
        (view) => ({ ok: true as const, view }),
        (cause: unknown) => ({ ok: false as const, cause }),
      );
    setBusy(false);
    if (!outcome.ok) {
      setError(await errorText(outcome.cause));
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Syncing ${{ folder: folderName }} to ${{ environment: labelOf(environmentId) }}`,
      description: gt`The first upload runs in the background.`,
    });
    openSyncDialog({ kind: "details", bindingId: outcome.view.binding.id });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Sync a local folder to a cloud environment</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              The folder and its cloud copy stay in step while this desktop app runs, so agents can
              keep working in the cloud when your computer sleeps.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            <div className="space-y-1.5">
              <Label>
                <T>Local folder</T>
              </Label>
              <div className="flex gap-2">
                <Input
                  size="sm"
                  readOnly
                  aria-label={gt`Local folder`}
                  placeholder={gt`No folder chosen`}
                  value={localPath}
                />
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void pickFolder()}
                >
                  <T>Choose…</T>
                </Button>
              </div>
            </div>
            {environmentId === null ? (
              <p className="text-muted-foreground text-sm">
                <T>No cloud environment of yours is connected.</T>
              </p>
            ) : (
              <>
                <div className="space-y-1.5">
                  <Label>
                    <T>Cloud environment</T>
                  </Label>
                  <Select
                    value={environmentId}
                    disabled={busy}
                    onValueChange={(value) => {
                      if (typeof value !== "string") return;
                      setPickedEnvironment(value as EnvironmentId);
                      setPickedProject(null);
                      setRemotePathDraft(null);
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={gt`Cloud environment`}>
                      <SelectValue>
                        {(value: string) => labelOf(value as EnvironmentId)}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {targets.map((target) => (
                        <SelectItem key={target} value={target}>
                          {labelOf(target)}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label>
                    <T>Cloud project</T>
                  </Label>
                  <Select
                    value={projectChoice}
                    disabled={busy}
                    onValueChange={(value) => {
                      if (typeof value !== "string") return;
                      setPickedProject(value);
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={gt`Cloud project`}>
                      <SelectValue>
                        {(value: string) =>
                          value === NEW_PROJECT
                            ? gt`New project`
                            : (cloudProjects.find((project) => project.id === value)?.title ??
                              value)
                        }
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value={NEW_PROJECT}>
                        <T>New project</T>
                      </SelectItem>
                      {cloudProjects.map((project) => (
                        <SelectItem key={project.id} value={project.id}>
                          {project.title}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="fwai-sync-remote-path">
                    <T>Folder in the cloud</T>
                  </Label>
                  <Input
                    id="fwai-sync-remote-path"
                    size="sm"
                    disabled={busy || chosenProject !== null}
                    value={remotePath}
                    onChange={(event) => setRemotePathDraft(event.currentTarget.value)}
                  />
                  <p className="text-muted-foreground text-xs">
                    {chosenProject !== null ? (
                      <T>
                        Files already in this folder are merged with yours; nothing is overwritten
                        without a copy.
                      </T>
                    ) : (
                      <T>
                        node_modules, virtual environments and build output are not synced; each
                        side installs its own.
                      </T>
                    )}
                  </p>
                </div>
              </>
            )}
            {unavailableReason === null ? null : (
              <p role="status" className="text-muted-foreground text-sm break-words">
                {unavailableReason}
              </p>
            )}
            {error === null ? null : (
              <p role="alert" className="text-destructive text-sm break-words">
                {error}
              </p>
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" disabled={busy} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button size="sm" disabled={!canSubmit} onClick={() => void submit()}>
            {busy ? <Spinner size="xs" /> : null}
            <T>Start syncing</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
