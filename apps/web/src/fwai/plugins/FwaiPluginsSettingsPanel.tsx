// fwai: Settings → Plugins. Installs from a folder (desktop, its own environment), a .zip or an
// HTTPS .zip URL, each through the review dialog; approves or discards waiting revisions; turns
// plugins on and off, lists their approved tools and uninstalls them. Only the account's own
// environments with Labs → Plugins on are listed; with none, the page sends the user to Labs.
import { useAtomValue } from "@effect/atom-react";
import { FwaiPluginUploadError } from "@t3tools/client-runtime/fwai/plugins/pluginAtoms";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  FwaiPluginInspection,
  FwaiPluginManifest,
  FwaiPluginSource,
  FwaiPluginSummary,
} from "@t3tools/contracts";
import { FWAI_PLUGIN_MAX_ZIP_BYTES } from "@t3tools/contracts";
import { Link, Navigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { part, plural, T, useGT, Var } from "gt-react";
import { ChevronDownIcon, EllipsisIcon, TriangleAlertIcon } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";

import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "../../components/settings/settingsLayout";
import { useSearchableSetting } from "../../components/settings/settingsSearch";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../components/ui/dialog";
import { Input } from "../../components/ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../../components/ui/menu";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { Switch } from "../../components/ui/switch";
import { toastManager } from "../../components/ui/toast";
import { requestConfirmDialog } from "../../confirmDialog";
import { isElectron } from "../../env";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import { type FwaiPluginReviewApproval, FwaiPluginReviewDialog } from "./FwaiPluginReviewDialog";
import { FwaiPluginIcon } from "./fwaiPluginIcons";
import { FwaiPluginToolList } from "./FwaiPluginToolList";
import {
  fwaiPluginEnvironmentIdsAtom,
  fwaiPluginsOffEverywhereAtom,
  fwaiPluginListAtom,
  fwaiPluginPath,
  fwaiPlugins,
} from "./pluginState";

const QUIET = { reportFailure: false } as const;
const isUploadError = Schema.is(FwaiPluginUploadError);

/** The server's own words for a failure; they stay English, like other server-authored errors. */
function failureText(result: AtomCommandResult<unknown, unknown>): string | null {
  if (result._tag === "Success" || isAtomCommandInterrupted(result)) return null;
  const error = squashAtomCommandFailure(result);
  return error instanceof Error && error.message.trim() !== "" ? error.message : String(error);
}

export function FwaiPluginsSettingsPanel(props: {
  readonly requestedEnvironmentId: EnvironmentId | null;
}) {
  const gt = useGT();
  const searchable = useSearchableSetting();
  const own = useAtomValue(fwaiPluginEnvironmentIdsAtom);
  const offEverywhere = useAtomValue(fwaiPluginsOffEverywhereAtom);
  const { environments } = useEnvironments();
  const primary = usePrimaryEnvironmentId();
  const [selected, setSelected] = useState<EnvironmentId | null>(null);
  const choice = selected ?? props.requestedEnvironmentId;
  const environmentId =
    (choice !== null && own.includes(choice) ? choice : null) ??
    (primary !== null && own.includes(primary) ? primary : null) ??
    own[0] ??
    null;
  const label = (id: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === id)?.label ?? id;
  const picker =
    own.length > 1 && environmentId !== null ? (
      <Select
        value={environmentId}
        onValueChange={(value) => {
          if (value !== null) setSelected(value as EnvironmentId);
        }}
      >
        <SelectTrigger aria-label={gt`Environment`} className="w-48" size="sm">
          <SelectValue>{label(environmentId)}</SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {own.map((id) => (
            <SelectItem key={id} value={id}>
              {label(id)}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    ) : null;

  if (offEverywhere) return <Navigate to="/settings/labs" hash="plugins-labs" replace />;
  return (
    <SettingsPageContainer>
      {environmentId === null ? (
        <SettingsSection {...searchable("plugins")}>
          <SettingsRow title={<T>Connect one of your environments to install plugins on it</T>} />
        </SettingsSection>
      ) : (
        <EnvironmentPlugins
          key={environmentId}
          environmentId={environmentId}
          canPickFolder={
            isElectron &&
            environmentId === primary &&
            window.desktopBridge?.pickFolder !== undefined
          }
          picker={picker}
        />
      )}
    </SettingsPageContainer>
  );
}

type Review =
  | { readonly _tag: "install"; readonly inspection: FwaiPluginInspection }
  | {
      readonly _tag: "pending";
      readonly pluginId: string;
      readonly inspection: FwaiPluginInspection;
    };

function EnvironmentPlugins(props: {
  readonly environmentId: EnvironmentId;
  readonly canPickFolder: boolean;
  readonly picker: ReactNode;
}) {
  const gt = useGT();
  const searchable = useSearchableSetting();
  const { environmentId } = props;
  const plugins = useAtomValue(fwaiPluginListAtom(environmentId));
  const canManage = useAtomValue(fwaiPlugins.setEnabled.permissionAtom(environmentId));
  const prepareZipUpload = useAtomCommand(fwaiPlugins.prepareZipUpload, QUIET);
  const uploadZip = useAtomCommand(fwaiPlugins.uploadZip, QUIET);
  const inspectSource = useAtomCommand(fwaiPlugins.inspectSource, QUIET);
  const confirmInstall = useAtomCommand(fwaiPlugins.confirmInstall, QUIET);
  const inspectPending = useAtomCommand(fwaiPlugins.inspectPendingRevision, QUIET);
  const approvePending = useAtomCommand(fwaiPlugins.approvePendingRevision, QUIET);
  const discardPending = useAtomCommand(fwaiPlugins.discardPendingRevision, QUIET);
  const setEnabled = useAtomCommand(fwaiPlugins.setEnabled, QUIET);
  const uninstall = useAtomCommand(fwaiPlugins.uninstall, QUIET);
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState<Review | null>(null);
  const [urlOpen, setUrlOpen] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const fail = (title: string, description: string | null) => {
    toastManager.add({ type: "error", title, ...(description ? { description } : {}) });
  };
  const run = (task: () => Promise<void>) => {
    if (busy) return Promise.resolve();
    setBusy(true);
    return task().finally(() => setBusy(false));
  };

  const inspect = (source: FwaiPluginSource) =>
    run(async () => {
      const result = await inspectSource({ environmentId, input: { source } });
      if (result._tag === "Success") setReview({ _tag: "install", inspection: result.value });
      else fail(gt`Could not read the plugin`, failureText(result));
    });

  const uploadFailure = (error: unknown) => {
    if (!isUploadError(error)) return String(error);
    const reason =
      error.reason === "offline"
        ? gt`The environment is offline.`
        : error.reason === "unauthorized"
          ? gt`This session could not authorize the upload.`
          : error.reason === "network"
            ? gt`The upload did not reach the environment.`
            : gt`The environment refused the archive.`;
    return error.detail === undefined ? reason : `${reason} ${error.detail}`;
  };

  const installZip = (file: File) =>
    run(async () => {
      if (file.size === 0 || file.size > FWAI_PLUGIN_MAX_ZIP_BYTES) {
        fail(gt`Could not read the plugin`, gt`A plugin archive is at most 10 MiB.`);
        return;
      }
      const prepared = await prepareZipUpload({ environmentId, input: { sizeBytes: file.size } });
      if (prepared._tag !== "Success") {
        fail(gt`Could not upload the plugin`, failureText(prepared));
        return;
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const uploaded = await uploadZip({
        environmentId,
        relativeUrl: prepared.value.relativeUrl,
        bytes,
      });
      if (uploaded._tag !== "Success") {
        if (!isAtomCommandInterrupted(uploaded)) {
          fail(gt`Could not upload the plugin`, uploadFailure(squashAtomCommandFailure(uploaded)));
        }
        return;
      }
      const result = await inspectSource({
        environmentId,
        input: { source: { _tag: "zip", uploadId: prepared.value.uploadId } },
      });
      if (result._tag === "Success") setReview({ _tag: "install", inspection: result.value });
      else fail(gt`Could not read the plugin`, failureText(result));
    });

  const pickFolder = async () => {
    const path = await window.desktopBridge?.pickFolder({ initialPath: null });
    if (path) await inspect({ _tag: "local", path });
  };

  const openPendingReview = (plugin: FwaiPluginSummary) =>
    run(async () => {
      const result = await inspectPending({ environmentId, input: { pluginId: plugin.id } });
      if (result._tag === "Success") {
        setReview({ _tag: "pending", pluginId: plugin.id, inspection: result.value });
      } else fail(gt`Could not read the update`, failureText(result));
    });

  const approve = (current: Review, approval: FwaiPluginReviewApproval) =>
    run(async () => {
      const result =
        current._tag === "install"
          ? await confirmInstall({
              environmentId,
              input: {
                inspectionId: current.inspection.inspectionId ?? "",
                expectedRevision: current.inspection.contentRevision,
                ...approval,
              },
            })
          : await approvePending({
              environmentId,
              input: {
                pluginId: current.pluginId,
                expectedRevision: current.inspection.contentRevision,
                ...approval,
              },
            });
      if (result._tag === "Success") setReview(null);
      else fail(gt`Could not approve the plugin`, failureText(result));
    });

  const discard = (plugin: FwaiPluginSummary) =>
    run(async () => {
      const result = await discardPending({ environmentId, input: { pluginId: plugin.id } });
      if (result._tag !== "Success") fail(gt`Could not discard the update`, failureText(result));
    });

  const toggle = (plugin: FwaiPluginSummary, enabled: boolean) =>
    run(async () => {
      const result = await setEnabled({ environmentId, input: { pluginId: plugin.id, enabled } });
      if (result._tag !== "Success") fail(gt`Could not change the plugin`, failureText(result));
    });

  const remove = async (plugin: FwaiPluginSummary) => {
    const name = plugin.manifest?.name ?? plugin.pendingManifest?.name ?? plugin.id;
    const question = gt`Uninstall ${{ name }}?\nIts data on this environment is deleted too.`;
    const confirmed =
      (await requestConfirmDialog(question, { variant: "destructive" })) ??
      window.confirm(question);
    if (!confirmed) return;
    await run(async () => {
      const result = await uninstall({ environmentId, input: { pluginId: plugin.id } });
      if (result._tag !== "Success") fail(gt`Could not uninstall ${{ name }}`, failureText(result));
    });
  };

  const installMenu = canManage ? (
    <Menu>
      <MenuTrigger
        render={<Button size="xs" variant="ghost-muted" disabled={busy || plugins === null} />}
      >
        {gt({ context: "button, opens the ways to install a plugin" })`Install`}
        <ChevronDownIcon className="size-3" aria-hidden />
      </MenuTrigger>
      <MenuPopup align="end">
        {props.canPickFolder ? (
          <MenuItem onClick={() => void pickFolder()}>
            <T>From a folder…</T>
          </MenuItem>
        ) : null}
        <MenuItem onClick={() => fileInput.current?.click()}>
          <T>From a .zip file…</T>
        </MenuItem>
        <MenuItem onClick={() => setUrlOpen(true)}>
          <T>From a URL…</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  ) : null;

  return (
    <>
      <SettingsSection
        {...searchable("plugins")}
        titleAction={props.picker}
        headerAction={installMenu}
      >
        {plugins === null ? (
          <SettingsRow title={<T>Loading plugins…</T>} />
        ) : plugins.length === 0 ? (
          <SettingsRow title={<T>No plugins yet</T>} />
        ) : (
          plugins.map((plugin) => (
            <PluginRow
              key={plugin.id}
              environmentId={environmentId}
              plugin={plugin}
              disabled={busy || !canManage}
              onToggle={(enabled) => void toggle(plugin, enabled)}
              onReview={() => void openPendingReview(plugin)}
              onDiscard={() => void discard(plugin)}
              onUninstall={() => void remove(plugin)}
            />
          ))
        )}
      </SettingsSection>
      <input
        ref={fileInput}
        type="file"
        accept=".zip,application/zip"
        className="hidden"
        aria-hidden
        tabIndex={-1}
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) void installZip(file);
        }}
      />
      {urlOpen ? (
        <UrlDialog
          onCancel={() => setUrlOpen(false)}
          onSubmit={(url) => {
            setUrlOpen(false);
            void inspect({ _tag: "url", url });
          }}
        />
      ) : null}
      {review !== null ? (
        <FwaiPluginReviewDialog
          inspection={review.inspection}
          busy={busy}
          onCancel={() => setReview(null)}
          onApprove={(approval) => void approve(review, approval)}
        />
      ) : null}
    </>
  );
}

function PluginRow(props: {
  readonly environmentId: EnvironmentId;
  readonly plugin: FwaiPluginSummary;
  readonly disabled: boolean;
  readonly onToggle: (enabled: boolean) => void;
  readonly onReview: () => void;
  readonly onDiscard: () => void;
  readonly onUninstall: () => void;
}) {
  const gt = useGT();
  const { plugin } = props;
  const manifest = plugin.manifest ?? plugin.pendingManifest;
  const name = manifest?.name ?? plugin.id;
  const openable =
    plugin.enabled && plugin.activeRevision !== null && plugin.integrityError === null;
  const pending = plugin.pendingRevision !== null;
  const firstReview = plugin.activeRevision === null;
  return (
    <SettingsRow
      title={
        <span className="flex min-w-0 items-center gap-2">
          <FwaiPluginIcon icon={manifest?.icon} className="size-4 shrink-0 text-muted-foreground" />
          {openable ? (
            <Link
              {...fwaiPluginPath(props.environmentId, plugin.id)}
              className="truncate hover:underline"
            >
              {name}
            </Link>
          ) : (
            <span className="truncate">{name}</span>
          )}
          {plugin.manifest ? (
            <span className="shrink-0 font-normal text-muted-foreground text-xs">
              {plugin.manifest.version}
            </span>
          ) : null}
          {pending ? (
            <Badge variant="warning" size="sm">
              {firstReview ? (
                <T>Waiting for review</T>
              ) : (
                <T>
                  Update <Var>{plugin.pendingManifest?.version ?? ""}</Var> waiting
                </T>
              )}
            </Badge>
          ) : null}
        </span>
      }
      description={
        plugin.integrityError !== null ? (
          <span className="flex items-center gap-1.5 text-warning-foreground">
            <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0 text-warning" />
            <T>Its files changed on disk, so it no longer loads. Install it again.</T>
          </span>
        ) : (
          manifest?.description
        )
      }
      control={
        <span className="flex items-center gap-2">
          {plugin.activeRevision !== null && plugin.manifest?.tools !== undefined ? (
            <ToolsButton manifest={plugin.manifest} />
          ) : null}
          {pending ? (
            <Button size="xs" variant="outline" disabled={props.disabled} onClick={props.onReview}>
              {gt({ context: "button, reviews a plugin update" })`Review`}
            </Button>
          ) : null}
          <Switch
            aria-label={gt`Turn ${{ name }} on or off`}
            checked={plugin.enabled}
            disabled={props.disabled || plugin.activeRevision === null}
            onCheckedChange={(checked) => props.onToggle(checked)}
          />
          <Menu>
            <MenuTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`More for ${{ name }}`}
                  disabled={props.disabled}
                />
              }
            >
              <EllipsisIcon />
            </MenuTrigger>
            <MenuPopup align="end">
              {pending ? (
                <MenuItem onClick={props.onDiscard}>
                  <T>Discard the waiting update</T>
                </MenuItem>
              ) : null}
              <MenuItem variant="destructive" onClick={props.onUninstall}>
                <T>Uninstall</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
        </span>
      }
    />
  );
}

function ToolsButton(props: { readonly manifest: FwaiPluginManifest }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const count = props.manifest.tools?.length ?? 0;
  return (
    <>
      <Button size="xs" variant="ghost-muted" onClick={() => setOpen(true)}>
        {gt`${plural({ count }, { one: part`${{ count }} tool`, other: part`${{ count }} tools` })}`}
      </Button>
      {open ? <ToolsDialog manifest={props.manifest} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function ToolsDialog(props: {
  readonly manifest: FwaiPluginManifest;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { manifest } = props;
  const toolDomains = manifest.toolDomains ?? [];
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <T>
              Tools in <Var>{manifest.name}</Var>
            </T>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            <FwaiPluginToolList tools={manifest.tools ?? []} />
            {toolDomains.length > 0 ? (
              <div>
                <p className="text-muted-foreground text-xs">
                  <T>Its tools connect to</T>
                </p>
                <p className="break-all font-mono text-xs">{toolDomains.join(" ")}</p>
              </div>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>
            {gt({ context: "button, closes a dialog" })`Close`}
          </DialogClose>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function UrlDialog(props: {
  readonly onCancel: () => void;
  readonly onSubmit: (url: string) => void;
}) {
  const gt = useGT();
  const [url, setUrl] = useState("");
  const valid = /^https:\/\/\S+$/i.test(url.trim());
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onCancel();
      }}
    >
      <DialogPopup className="max-w-md">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (valid) props.onSubmit(url.trim());
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>Install from a URL</T>
            </DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <Input
              autoFocus
              type="url"
              inputMode="url"
              aria-label={gt`Plugin archive URL`}
              placeholder="https://example.com/plugin.zip"
              value={url}
              onChange={(event) => setUrl(event.currentTarget.value)}
            />
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </DialogClose>
            <Button type="submit" disabled={!valid}>
              {gt({ context: "button, reads a plugin to review it" })`Continue`}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
