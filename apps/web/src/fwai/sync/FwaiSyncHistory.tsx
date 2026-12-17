import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  FwaiSyncSnapshot,
  FwaiSyncSnapshotFileVersion,
  FwaiSyncSnapshotReason,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import { toastManager } from "../../components/ui/toast";
import { useClientSettings } from "../../hooks/useSettings";
import type { MessageResolver } from "../../i18n/messages";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { fwaiSyncEnvironment } from "./desktopSyncState";
import { confirmSync, errorText } from "./syncCopy";
import { formatBytes } from "./syncStatus.logic";

function reasonLabel(reason: FwaiSyncSnapshotReason, resolve: MessageResolver) {
  switch (reason) {
    case "turn":
      return resolve(msg`Before an agent turn`);
    case "scheduled":
      return resolve(msg({ context: "a snapshot taken on a schedule" })`Scheduled`);
    case "manual":
      return resolve(msg({ context: "a snapshot the user took" })`Taken by you`);
    case "before-restore":
      return resolve(msg`Before a restore`);
  }
}

/**
 * Cloud history of a synced folder: a file's versions, or the whole folder at a point in time.
 * Every restore snapshots first, so the toast offers to undo it.
 */
export function FwaiSyncHistory(props: {
  readonly environmentId: EnvironmentId;
  readonly root: string;
  readonly initialPath?: string;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const options = { reportFailure: false };
  const listSnapshots = useAtomCommand(fwaiSyncEnvironment.listSnapshots, options);
  const createSnapshot = useAtomCommand(fwaiSyncEnvironment.createSnapshot, options);
  const listVersions = useAtomCommand(fwaiSyncEnvironment.fileVersions, options);
  const restore = useAtomCommand(fwaiSyncEnvironment.restoreSnapshot, options);
  const canRestore = useAtomValue(
    fwaiSyncEnvironment.restoreSnapshot.permissionAtom(props.environmentId),
  );
  const [path, setPath] = useState(props.initialPath ?? "");
  const [versions, setVersions] = useState<ReadonlyArray<FwaiSyncSnapshotFileVersion> | null>(null);
  const [snapshots, setSnapshots] = useState<ReadonlyArray<FwaiSyncSnapshot> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const environmentId = props.environmentId;

  const report = (result: AtomCommandResult<unknown, unknown>, title: string) => {
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      void errorText(squashAtomCommandFailure(result)).then((text) =>
        setError(`${title}: ${text}`),
      );
    }
  };

  const showVersions = async () => {
    const relative = path.trim().replace(/^\/+/u, "");
    if (relative === "") return;
    setBusy(true);
    setError(null);
    const result = await listVersions({
      environmentId,
      input: { root: props.root, path: relative },
    });
    setBusy(false);
    if (result._tag === "Success") setVersions(result.value);
    else report(result, gt`Could not read the file's versions`);
  };

  const showSnapshots = async () => {
    setBusy(true);
    setError(null);
    const result = await listSnapshots({ environmentId, input: { root: props.root } });
    setBusy(false);
    if (result._tag === "Success") setSnapshots(result.value.toReversed());
    else report(result, gt`Could not read the folder's history`);
  };

  const takeSnapshot = async () => {
    setBusy(true);
    setError(null);
    const result = await createSnapshot({ environmentId, input: { root: props.root } });
    setBusy(false);
    if (result._tag !== "Success") return report(result, gt`Could not take a snapshot`);
    toastManager.add({ type: "success", title: gt`Snapshot taken` });
    if (snapshots !== null) void showSnapshots();
  };

  const runRestore = async (
    snapshotId: FwaiSyncSnapshot["id"],
    paths: ReadonlyArray<string> | undefined,
  ) => {
    setBusy(true);
    setError(null);
    const result = await restore({
      environmentId,
      input: { snapshotId, ...(paths === undefined ? {} : { paths }) },
    });
    setBusy(false);
    if (result._tag !== "Success") return report(result, gt`Could not restore`);
    const { restoredFiles, removedFiles, undoSnapshotId } = result.value;
    toastManager.add({
      type: "success",
      title: gt`Restored`,
      description: gt`${{ restored: restoredFiles }} files restored, ${{ removed: removedFiles }} removed. They reach this computer with the next sync.`,
      ...(undoSnapshotId === null
        ? {}
        : {
            actionProps: {
              children: gt`Undo`,
              onClick: () => void runRestore(undoSnapshotId, paths),
            },
          }),
    });
    if (versions !== null) void showVersions();
    if (snapshots !== null) void showSnapshots();
  };

  const restoreFile = async (version: FwaiSyncSnapshotFileVersion) => {
    const relative = path.trim().replace(/^\/+/u, "");
    const when = formatDateTimeTimestamp(version.createdAt, timestampFormat);
    if (
      !(await confirmSync(
        gt`Restore ${{ path: relative }} as it was at ${{ when }}? The current version stays in history.`,
      ))
    ) {
      return;
    }
    await runRestore(version.snapshotId, [relative]);
  };

  const restoreFolder = async (snapshot: FwaiSyncSnapshot) => {
    const when = formatDateTimeTimestamp(snapshot.createdAt, timestampFormat);
    if (
      !(await confirmSync(
        gt`Restore the whole folder as it was at ${{ when }}? Files added since then are removed. The current state stays in history, so you can undo this.`,
        true,
      ))
    ) {
      return;
    }
    await runRestore(snapshot.id, undefined);
  };

  return (
    <div className="flex flex-col gap-4 text-sm">
      <section className="flex flex-col gap-2">
        <h3 className="font-medium">
          <T>A file's versions</T>
        </h3>
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void showVersions();
          }}
        >
          <Input
            size="sm"
            placeholder={gt`Path in the folder, e.g. src/index.ts`}
            aria-label={gt`File path`}
            value={path}
            onChange={(event) => setPath(event.currentTarget.value)}
          />
          <Button size="sm" variant="outline" type="submit" disabled={busy || path.trim() === ""}>
            <T>Show versions</T>
          </Button>
        </form>
        {versions === null ? null : versions.length === 0 ? (
          <p className="text-muted-foreground">
            <T>No saved versions of this file.</T>
          </p>
        ) : (
          <ul className="flex max-h-48 flex-col gap-1 overflow-auto">
            {versions.map((version) => (
              <li key={version.snapshotId} className="flex items-center justify-between gap-2">
                <span className="tabular-nums">
                  {formatDateTimeTimestamp(version.createdAt, timestampFormat)} ·{" "}
                  {formatBytes(version.size)}
                </span>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy || !canRestore}
                  onClick={() => void restoreFile(version)}
                >
                  <T>Restore</T>
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <h3 className="font-medium">
            <T>The folder at a point in time</T>
          </h3>
          <div className="flex gap-2">
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => void showSnapshots()}
            >
              {snapshots === null ? gt`Show snapshots` : gt`Refresh`}
            </Button>
            <Button
              size="xs"
              variant="outline"
              disabled={busy || !canRestore}
              onClick={() => void takeSnapshot()}
            >
              <T>Take a snapshot now</T>
            </Button>
          </div>
        </div>
        {snapshots === null ? null : snapshots.length === 0 ? (
          <p className="text-muted-foreground">
            <T>No snapshots yet.</T>
          </p>
        ) : (
          <ul className="flex max-h-56 flex-col gap-1 overflow-auto">
            {snapshots.map((snapshot) => (
              <li key={snapshot.id} className="flex items-center justify-between gap-2">
                <span>
                  <span className="tabular-nums">
                    {formatDateTimeTimestamp(snapshot.createdAt, timestampFormat)}
                  </span>{" "}
                  <span className="text-muted-foreground">
                    · {reasonLabel(snapshot.reason, resolve)} ·{" "}
                    {gt`${{ count: snapshot.files }} files`}
                  </span>
                </span>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy || !canRestore}
                  onClick={() => void restoreFolder(snapshot)}
                >
                  <T>Restore folder</T>
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>
      {busy ? <Spinner size="xs" /> : null}
      {error === null ? null : (
        <p role="alert" className="text-destructive break-words">
          {error}
        </p>
      )}
    </div>
  );
}
