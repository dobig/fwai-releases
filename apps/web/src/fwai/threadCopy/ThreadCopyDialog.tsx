import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  threadCopyCanRetryWithoutCode,
  type EnvironmentId,
  type ProjectId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import {
  threadCopyFailureMessage,
  toThreadCopyFailure,
  type ThreadCopyFailure,
} from "@t3tools/client-runtime/state/fwai-thread-copy";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../components/ui/dialog";
import { Label } from "../../components/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { Spinner } from "../../components/ui/spinner";
import { Switch } from "../../components/ui/switch";
import { toastManager } from "../../components/ui/toast";
import { randomUUID } from "../../lib/utils";
import { useThreadShell } from "../../state/entities";
import { useChatProjects } from "../generalMode/useChatProjects";
import { useEnvironments } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { closeThreadCopyDialog, threadCopyDialogThreadAtom } from "./threadCopyDialogState";
import { threadCopy, threadCopyAvailabilityAtom, threadCopyTargetsAtom } from "./threadCopyState";

export function ThreadCopyDialogHost() {
  useAtomValue(threadCopyAvailabilityAtom);
  const threadRef = useAtomValue(threadCopyDialogThreadAtom);
  if (threadRef === null) return null;
  return (
    <ThreadCopyDialog
      key={`${threadRef.environmentId}:${threadRef.threadId}`}
      threadRef={threadRef}
      onClose={closeThreadCopyDialog}
    />
  );
}

const newCopyId = () => randomUUID().replaceAll("-", "");

function ThreadCopyDialog({
  threadRef,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const navigate = useNavigate();
  const thread = useThreadShell(threadRef);
  const projects = useChatProjects();
  const { environments } = useEnvironments();
  const targets = useAtomValue(threadCopyTargetsAtom(threadRef.environmentId));
  const copy = useAtomCommand(threadCopy.copy, { reportFailure: false });

  const [pickedEnvironment, setPickedEnvironment] = useState<EnvironmentId | null>(null);
  const [pickedProject, setPickedProject] = useState<ProjectId | null>(null);
  const [withCode, setWithCode] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ThreadCopyFailure | null>(null);
  // One id per copy asked for: retrying after a lost answer lands on the same thread.
  const [copyId] = useState(newCopyId);

  const labelOf = (environmentId: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === environmentId)?.label ??
    environmentId;
  const environmentId =
    pickedEnvironment !== null && targets.includes(pickedEnvironment)
      ? pickedEnvironment
      : (targets[0] ?? null);
  const sourceKey =
    projects.find(
      (project) =>
        project.environmentId === threadRef.environmentId && project.id === thread?.projectId,
    )?.repositoryIdentity?.canonicalKey ?? null;
  const targetProjects = projects.filter(
    (project) =>
      project.environmentId === environmentId &&
      project.isScratch !== true &&
      project.archivedAt == null,
  );
  const project =
    targetProjects.find((candidate) => candidate.id === pickedProject) ??
    targetProjects.find(
      (candidate) => sourceKey !== null && candidate.repositoryIdentity?.canonicalKey === sourceKey,
    ) ??
    targetProjects[0] ??
    null;
  const sameRepository =
    sourceKey !== null && project?.repositoryIdentity?.canonicalKey === sourceKey;
  const codeAllowed = useAtomValue(
    threadCopy.canCopyCodeAtom(threadRef.environmentId)(environmentId),
  );
  const includeCode = withCode && sameRepository && codeAllowed;

  const run = async (code: boolean) => {
    if (environmentId === null || project === null) return;
    setBusy(true);
    setError(null);
    const result = await copy({
      source: threadRef,
      targetEnvironmentId: environmentId,
      projectId: project.id,
      withCode: code,
      copyId,
    });
    setBusy(false);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      setError(toThreadCopyFailure(squashAtomCommandFailure(result)));
      return;
    }
    onClose();
    toastManager.add({
      type: "success",
      title: gt`Copied to ${{ environment: labelOf(environmentId) }}`,
      ...(result.value.codeSkipped
        ? {
            description: gt`Only the conversation was copied: the thread is not in a git repository.`,
          }
        : {}),
    });
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, result.value.threadId)),
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>Copy to another environment</T>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            {environmentId === null ? (
              <p className="text-muted-foreground text-sm">
                <T>No other environment of yours is connected.</T>
              </p>
            ) : (
              <>
                <div className="space-y-1.5">
                  <Label>
                    <T>Environment</T>
                  </Label>
                  <Select
                    value={environmentId}
                    disabled={busy}
                    onValueChange={(value) => {
                      if (typeof value !== "string") return;
                      setPickedEnvironment(value as EnvironmentId);
                      setPickedProject(null);
                      setError(null);
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={gt`Environment`}>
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
                    <T>Project</T>
                  </Label>
                  {project === null ? (
                    <p className="text-muted-foreground text-sm">
                      <T>That environment has no projects.</T>
                    </p>
                  ) : (
                    <Select
                      value={project.id}
                      disabled={busy}
                      onValueChange={(value) => {
                        if (typeof value !== "string") return;
                        setPickedProject(value as ProjectId);
                        setError(null);
                      }}
                    >
                      <SelectTrigger size="sm" aria-label={gt`Project`}>
                        <SelectValue>
                          {(value: string) =>
                            targetProjects.find((candidate) => candidate.id === value)?.title ??
                            value
                          }
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        {targetProjects.map((candidate) => (
                          <SelectItem key={candidate.id} value={candidate.id}>
                            {candidate.title}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  )}
                </div>
                <div className="flex items-center justify-between gap-3">
                  <div className="space-y-0.5">
                    <Label htmlFor="thread-copy-code">
                      <T>Include code changes</T>
                    </Label>
                    {project !== null && !sameRepository ? (
                      <p className="text-muted-foreground text-xs">
                        <T>This project is not the same repository.</T>
                      </p>
                    ) : !codeAllowed ? (
                      <p className="text-muted-foreground text-xs">
                        <T>This connection can't copy code changes.</T>
                      </p>
                    ) : null}
                  </div>
                  <Switch
                    id="thread-copy-code"
                    checked={includeCode}
                    disabled={busy || !sameRepository || !codeAllowed}
                    onCheckedChange={(checked) => setWithCode(Boolean(checked))}
                  />
                </div>
              </>
            )}
            {error === null ? null : (
              <p role="alert" className="text-destructive text-sm">
                {threadCopyFailureMessage(error, resolve)}
              </p>
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" disabled={busy} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          {error !== null &&
          includeCode &&
          error.reason !== "unavailable" &&
          threadCopyCanRetryWithoutCode(error.reason) ? (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(false)}>
              <T>Copy conversation only</T>
            </Button>
          ) : null}
          <Button
            size="sm"
            disabled={busy || environmentId === null || project === null}
            onClick={() => void run(includeCode)}
          >
            {busy ? <Spinner size="xs" /> : null}
            {busy ? gt`Copying…` : gt({ context: "button, copy a thread" })`Copy`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
