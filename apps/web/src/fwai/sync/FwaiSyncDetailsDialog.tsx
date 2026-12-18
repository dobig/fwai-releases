import { useAtomValue } from "@effect/atom-react";
import {
  FWAI_SYNC_DEFAULT_DELETION_GUARD,
  type FwaiSyncBindingView,
  type FwaiSyncDeletionGuard,
  type FwaiSyncEvent,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages, Var } from "gt-react";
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
import { toastManager } from "../../components/ui/toast";
import { Toggle, ToggleGroup } from "../../components/ui/toggle-group";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useClientSettings } from "../../hooks/useSettings";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useEnvironments } from "../../state/environments";
import { shellEnvironment } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { FwaiSyncBadgeLabel } from "./FwaiSyncBadge";
import { FwaiSyncHistory } from "./FwaiSyncHistory";
import type { FwaiSyncControl } from "./desktopSyncState";
import {
  confirmSync,
  errorText,
  eventDescription,
  holdDescription,
  problemKindLabel,
} from "./syncCopy";
import {
  conflictEvents,
  formatBytes,
  joinPath,
  syncBadgeOf,
  UPLOAD_LIMIT_PRESETS,
  type SyncConflictEvent,
} from "./syncStatus.logic";

type Tab = "status" | "conflicts" | "history" | "settings";

const HANDLED_KEY = "fwai:sync:handled-events";
const HandledIds = Schema.Array(Schema.String);

/** One binding as this desktop holds it: live state and every action, each with its way back. */
export function FwaiSyncDetailsDialog(props: {
  readonly sync: FwaiSyncControl;
  readonly view: FwaiSyncBindingView;
  readonly events: ReadonlyArray<FwaiSyncEvent>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { sync, view, onClose } = props;
  const { binding, status } = view;
  const [tab, setTab] = useState<Tab>("status");
  const [historyPath, setHistoryPath] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const { environments } = useEnvironments();
  const environmentLabel =
    environments.find((environment) => environment.environmentId === binding.environmentId)
      ?.label ?? binding.environmentId;
  const [handled, setHandled] = useLocalStorage(HANDLED_KEY, [], HandledIds);
  const conflicts = conflictEvents(props.events, binding.id);
  const openConflicts =
    status.conflicts.length + conflicts.filter((event) => !handled.includes(event.id)).length;

  const run = async (action: () => Promise<void>, failureTitle: string) => {
    setBusy(true);
    const outcome = await action().then(
      () => null,
      (error: unknown) => error,
    );
    setBusy(false);
    if (outcome !== null) {
      toastManager.add({
        type: "error",
        title: failureTitle,
        description: await errorText(outcome),
      });
      return false;
    }
    return true;
  };

  const unbind = async () => {
    const confirmed = await confirmSync(
      gt`Stop syncing ${{ localPath: binding.localPath }} with ${{ environment: environmentLabel }}? Both folders keep their files; you can bind them again later.`,
      true,
    );
    if (!confirmed) return;
    if (await run(() => sync.removeBinding(binding.id), gt`Could not stop syncing`)) {
      toastManager.add({ type: "success", title: gt`Sync stopped` });
      onClose();
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle>
              <T>Cloud sync</T>
            </DialogTitle>
            <FwaiSyncBadgeLabel badge={syncBadgeOf(view)} />
          </div>
          <DialogDescription className="break-all">
            <T>
              <Var>{binding.localPath}</Var> ↔ <Var>{environmentLabel}</Var>:{" "}
              <Var>{binding.remotePath}</Var>
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <ToggleGroup
            value={[tab]}
            onValueChange={(value) => {
              const next = value[0];
              if (typeof next === "string") setTab(next as Tab);
            }}
            aria-label={gt`Cloud sync sections`}
          >
            <Toggle value="status">
              <T>Status</T>
            </Toggle>
            <Toggle value="conflicts">
              {openConflicts > 0
                ? gt`Conflicts (${{ count: openConflicts }})`
                : gt({ context: "tab title" })`Conflicts`}
            </Toggle>
            <Toggle value="history">
              <T>History</T>
            </Toggle>
            <Toggle value="settings">
              <T>Settings</T>
            </Toggle>
          </ToggleGroup>
          {tab === "status" ? (
            <StatusTab {...props} busy={busy} run={run} />
          ) : tab === "conflicts" ? (
            <ConflictsTab
              view={view}
              {...(sync.restoreConflictCopy === undefined
                ? {}
                : { restore: sync.restoreConflictCopy })}
              run={run}
              conflicts={conflicts}
              handled={handled}
              setHandled={(id, value) =>
                setHandled((current) =>
                  value
                    ? [...current.filter((entry) => entry !== id), id].slice(-500)
                    : current.filter((entry) => entry !== id),
                )
              }
              onShowVersions={(path) => {
                setHistoryPath(path);
                setTab("history");
              }}
            />
          ) : tab === "history" ? (
            <FwaiSyncHistory
              environmentId={binding.environmentId}
              root={binding.remotePath}
              {...(historyPath === undefined ? {} : { initialPath: historyPath })}
            />
          ) : (
            <SettingsTab sync={sync} view={view} busy={busy} run={run} />
          )}
        </DialogPanel>
        <DialogFooter>
          <Button
            variant="destructive-outline"
            size="sm"
            disabled={busy}
            onClick={() => void unbind()}
          >
            <T>Stop syncing</T>
          </Button>
          {binding.paused ? (
            <Button
              size="sm"
              disabled={busy}
              onClick={() =>
                void run(() => sync.resumeBinding(binding.id), gt`Could not resume sync`)
              }
            >
              <T>Resume</T>
            </Button>
          ) : (
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() =>
                void run(() => sync.pauseBinding(binding.id), gt`Could not pause sync`)
              }
            >
              <T>Pause</T>
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

type Run = (action: () => Promise<void>, failureTitle: string) => Promise<boolean>;

function StatusTab(props: {
  readonly sync: FwaiSyncControl;
  readonly view: FwaiSyncBindingView;
  readonly events: ReadonlyArray<FwaiSyncEvent>;
  readonly busy: boolean;
  readonly run: Run;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const { sync, view, busy, run } = props;
  const { binding, status } = view;
  const upload = status.initialUpload;
  const hold = status.hold ?? null;
  const recent = props.events
    .filter((event) => event.bindingId === binding.id)
    .slice(-20)
    .toReversed();

  return (
    <div className="flex flex-col gap-4 text-sm">
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
        <dt className="text-muted-foreground">
          <T>This computer</T>
        </dt>
        <dd>{status.localConnected ? gt`Connected` : gt`Not connected`}</dd>
        <dt className="text-muted-foreground">
          <T>Cloud</T>
        </dt>
        <dd>{status.cloudConnected ? gt`Connected` : gt`Not connected`}</dd>
        {upload !== null ? (
          <>
            <dt className="text-muted-foreground">
              <T>First upload</T>
            </dt>
            <dd>
              {gt`${{ received: upload.receivedFiles }} of ${{ expected: upload.expectedFiles }} files, ${{ bytes: formatBytes(upload.receivedBytes) }}`}
            </dd>
          </>
        ) : null}
        {status.pendingFiles !== null && status.pendingFiles > 0 ? (
          <>
            <dt className="text-muted-foreground">
              <T>To upload</T>
            </dt>
            <dd>{status.pendingFiles}</dd>
          </>
        ) : null}
        <dt className="text-muted-foreground">
          <T>Last updated</T>
        </dt>
        <dd>{formatDateTimeTimestamp(status.updatedAt, timestampFormat)}</dd>
      </dl>
      {status.lastError !== null ? (
        <p role="alert" className="text-destructive break-words">
          {status.lastError}
        </p>
      ) : null}
      {hold !== null && hold.reason !== "deletions" ? (
        <p className="text-muted-foreground">{holdDescription(hold, resolve)}</p>
      ) : null}
      {hold?.reason === "deletions" ? (
        <section className="flex flex-col gap-2 rounded-md border border-warning/40 p-3">
          <h3 className="font-medium">
            {gt`${{ deletions: hold.pending.deletions }} of ${{ total: hold.pending.total }} files deleted on this computer`}
          </h3>
          <p className="text-muted-foreground">{holdDescription(hold, resolve)}</p>
          <ul className="max-h-32 overflow-auto font-mono text-xs">
            {hold.pending.sample.map((path) => (
              <li key={path} className="truncate">
                {path}
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="destructive-outline"
              disabled={busy}
              onClick={() =>
                void (async () => {
                  const confirmed = await confirmSync(
                    gt`Delete these ${{ count: hold.pending.deletions }} files in the cloud too? Cloud history keeps a copy.`,
                    true,
                  );
                  if (confirmed) {
                    await run(
                      () => sync.confirmDeletions(binding.id),
                      gt`Could not confirm the deletions`,
                    );
                  }
                })()
              }
            >
              <T>Delete in the cloud too</T>
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() =>
                void run(
                  () => sync.discardDeletions(binding.id),
                  gt`Could not bring the files back`,
                )
              }
            >
              <T>Bring the files back</T>
            </Button>
          </div>
        </section>
      ) : null}
      {status.problems.length > 0 ? (
        <section className="flex flex-col gap-1">
          <h3 className="font-medium">
            <T>Not syncing</T>
          </h3>
          <ul className="flex flex-col gap-1">
            {status.problems.map((problem) => (
              <li key={`${problem.side}:${problem.path}`} className="break-words">
                <span className="font-mono text-xs">{problem.path}</span>{" "}
                <span className="text-muted-foreground">
                  · {problemKindLabel(problem.kind, resolve)}
                  {problem.message ? ` · ${problem.message}` : ""}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <section className="flex flex-col gap-1">
        <h3 className="font-medium">
          <T>Recent activity</T>
        </h3>
        {recent.length === 0 ? (
          <p className="text-muted-foreground">
            <T>Nothing yet.</T>
          </p>
        ) : (
          <ul className="flex max-h-48 flex-col gap-1 overflow-auto">
            {recent.map((event) => (
              <li key={event.id} className="break-words">
                <span className="text-muted-foreground tabular-nums">
                  {formatDateTimeTimestamp(event.at, timestampFormat)}
                </span>{" "}
                {eventDescription(event, resolve)}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function ConflictsTab(props: {
  readonly view: FwaiSyncBindingView;
  readonly restore?: (bindingId: string, eventId: string) => Promise<void>;
  readonly run: Run;
  readonly conflicts: ReadonlyArray<SyncConflictEvent>;
  readonly handled: ReadonlyArray<string>;
  readonly setHandled: (id: string, handled: boolean) => void;
  readonly onShowVersions: (path: string) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, { reportFailure: false });
  const { binding, status } = props.view;
  const [restoring, setRestoring] = useState<string | null>(null);

  const reveal = async (relative: string) => {
    if (localEnvironmentId === null) return;
    const result = await openInEditor({
      environmentId: localEnvironmentId,
      input: {
        cwd: joinPath(binding.localPath, relative),
        editor: "file-manager",
        position: {},
        reveal: true,
      },
    });
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: gt`Could not show the file` });
    }
  };

  if (status.conflicts.length === 0 && props.conflicts.length === 0) {
    return (
      <p className="text-muted-foreground text-sm">
        <T>
          No conflicts. When both sides change the same file, one version stays and the other is
          kept for 7 days so you can restore it.
        </T>
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-3 text-sm">
      {status.conflicts.map((conflict) => (
        <div key={conflict.root} className="rounded-md border border-warning/40 p-3">
          <p className="font-mono text-xs break-all">{conflict.root}</p>
          <p className="text-muted-foreground">
            <T>Changed on both sides; settling now.</T>
          </p>
        </div>
      ))}
      {props.conflicts.map((event) => {
        const isHandled = props.handled.includes(event.id);
        return (
          <div
            key={event.id}
            data-testid="fwai-sync-conflict"
            data-handled={isHandled}
            className="flex flex-col gap-2 rounded-md border p-3"
          >
            <p className="break-words">
              <span className="text-muted-foreground tabular-nums">
                {formatDateTimeTimestamp(event.at, timestampFormat)}
              </span>{" "}
              {eventDescription(event, resolve)}
            </p>
            <div className="flex flex-wrap gap-2">
              {event.type === "conflict-resolved" ? (
                <>
                  {event.copy !== undefined && props.restore !== undefined ? (
                    <Button
                      size="xs"
                      variant="outline"
                      data-testid="fwai-sync-restore"
                      disabled={event.restoredAt !== undefined || restoring !== null}
                      onClick={() => {
                        const restore = props.restore!;
                        setRestoring(event.id);
                        void props
                          .run(
                            () => restore(binding.id, event.id),
                            gt`Could not restore the other version`,
                          )
                          .finally(() => setRestoring(null));
                      }}
                    >
                      {event.restoredAt !== undefined
                        ? gt`Restored`
                        : gt`Restore the other version`}
                    </Button>
                  ) : null}
                  {event.savedAs !== null ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={localEnvironmentId === null}
                      onClick={() => void reveal(event.savedAs ?? event.path)}
                    >
                      <T>Show your copy</T>
                    </Button>
                  ) : null}
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={localEnvironmentId === null}
                    onClick={() => void reveal(event.path)}
                  >
                    {event.winner === "local" ? (
                      <T>Show this computer's version</T>
                    ) : (
                      <T>Show the cloud version</T>
                    )}
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => props.onShowVersions(event.path)}
                  >
                    <T>Versions</T>
                  </Button>
                </>
              ) : null}
              <Button
                size="xs"
                variant={isHandled ? "ghost" : "outline"}
                onClick={() => props.setHandled(event.id, !isHandled)}
              >
                {isHandled ? gt`Mark as open` : gt`Mark as handled`}
              </Button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function SettingsTab(props: {
  readonly sync: FwaiSyncControl;
  readonly view: FwaiSyncBindingView;
  readonly busy: boolean;
  readonly run: Run;
}) {
  const gt = useGT();
  const { sync, view, busy, run } = props;
  const { binding } = view;
  const guard = binding.deletionGuard ?? FWAI_SYNC_DEFAULT_DELETION_GUARD;
  const [draft, setDraft] = useState<FwaiSyncDeletionGuard>(guard);
  const limitValue =
    binding.uploadLimitBytesPerSecond === null ? "none" : String(binding.uploadLimitBytesPerSecond);
  const limitLabel = (value: string) =>
    value === "none" ? gt`No limit` : gt`${{ rate: formatBytes(Number(value)) }}/s`;
  const presets = UPLOAD_LIMIT_PRESETS.map((preset) => (preset === null ? "none" : String(preset)));
  if (!presets.includes(limitValue)) presets.push(limitValue);
  const draftValid =
    Number.isInteger(draft.maxCount) &&
    Number.isInteger(draft.minCount) &&
    draft.maxCount >= 0 &&
    draft.minCount >= 0 &&
    draft.maxFraction >= 0 &&
    draft.maxFraction <= 1;
  const draftChanged =
    draft.maxCount !== guard.maxCount ||
    draft.minCount !== guard.minCount ||
    draft.maxFraction !== guard.maxFraction;

  return (
    <div className="flex flex-col gap-4 text-sm">
      <div className="flex items-center justify-between gap-3">
        <div className="space-y-0.5">
          <Label>
            <T>Upload limit</T>
          </Label>
          <p className="text-muted-foreground text-xs">
            <T>Caps how fast this folder uploads to the cloud.</T>
          </p>
        </div>
        <Select
          value={limitValue}
          disabled={busy}
          onValueChange={(value) => {
            if (typeof value !== "string") return;
            void run(
              () => sync.setUploadLimit(binding.id, value === "none" ? null : Number(value)),
              gt`Could not change the upload limit`,
            );
          }}
        >
          <SelectTrigger size="sm" className="w-40" aria-label={gt`Upload limit`}>
            <SelectValue>{(value: string) => limitLabel(value)}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {presets.map((preset) => (
              <SelectItem key={preset} value={preset}>
                {limitLabel(preset)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      <section className="flex flex-col gap-2">
        <div className="space-y-0.5">
          <Label>
            <T>Deletion protection</T>
          </Label>
          <p className="text-muted-foreground text-xs">
            <T>
              Sync waits for you when one batch deletes more than the maximum, or at least the
              minimum that is also more than the share of the folder.
            </T>
          </p>
        </div>
        <div className="grid grid-cols-3 gap-2">
          <label className="flex flex-col gap-1">
            <span className="text-muted-foreground text-xs">
              <T>Maximum files</T>
            </span>
            <Input
              size="sm"
              type="number"
              min={0}
              value={draft.maxCount}
              onChange={(event) =>
                setDraft({ ...draft, maxCount: Number(event.currentTarget.value) })
              }
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-muted-foreground text-xs">
              <T>Share of the folder (%)</T>
            </span>
            <Input
              size="sm"
              type="number"
              min={0}
              max={100}
              value={Math.round(draft.maxFraction * 100)}
              onChange={(event) =>
                setDraft({ ...draft, maxFraction: Number(event.currentTarget.value) / 100 })
              }
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-muted-foreground text-xs">
              <T>Minimum files</T>
            </span>
            <Input
              size="sm"
              type="number"
              min={0}
              value={draft.minCount}
              onChange={(event) =>
                setDraft({ ...draft, minCount: Number(event.currentTarget.value) })
              }
            />
          </label>
        </div>
        <div className="flex gap-2">
          <Button
            size="sm"
            disabled={busy || !draftValid || !draftChanged}
            onClick={() =>
              void run(
                () => sync.setDeletionGuard(binding.id, draft),
                gt`Could not save deletion protection`,
              )
            }
          >
            <T>Save</T>
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={busy || binding.deletionGuard === undefined}
            onClick={() =>
              void run(
                async () => {
                  await sync.setDeletionGuard(binding.id, null);
                  setDraft(FWAI_SYNC_DEFAULT_DELETION_GUARD);
                },
                gt`Could not reset deletion protection`,
              )
            }
          >
            <T>Use defaults</T>
          </Button>
        </div>
      </section>
      <section className="flex flex-col gap-1">
        <Label>
          <T>Not synced</T>
        </Label>
        <p className="text-muted-foreground text-xs break-words font-mono">
          {binding.ignores.join(", ")}
        </p>
      </section>
    </div>
  );
}
