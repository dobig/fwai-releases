// fwai: `/plugins/$environmentId/$pluginId`, one plugin full page, opened from the sidebar or
// the command palette. A new approved revision mounts a new frame.
import { useAtomValue } from "@effect/atom-react";
import { isFwaiPluginOpenable } from "@t3tools/client-runtime/fwai/plugins/pluginState";
import type { EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { Settings2Icon } from "lucide-react";

import { Button } from "../../components/ui/button";
import { SidebarInset } from "../../components/ui/sidebar";
import { WorkspacePageHeader } from "../../components/WorkspacePageHeader";
import { isElectron } from "../../env";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { isSharedEnvironmentAtom } from "../../state/sharing";
import { FwaiPluginFrame } from "./FwaiPluginFrame";
import { FwaiPluginWriteConfirmHost } from "./FwaiPluginWriteConfirm";
import { FwaiPluginIcon } from "./fwaiPluginIcons";
import { fwaiPluginListAtom, fwaiPluginSettingsPath } from "./pluginState";

export function FwaiPluginPage(props: {
  readonly environmentId: EnvironmentId;
  readonly pluginId: string;
}) {
  const gt = useGT();
  const shared = useAtomValue(isSharedEnvironmentAtom(props.environmentId));
  const plugins = useAtomValue(fwaiPluginListAtom(props.environmentId));
  const plugin = shared ? undefined : plugins?.find((entry) => entry.id === props.pluginId);
  const name = plugin?.manifest?.name ?? props.pluginId;

  return (
    <SidebarInset
      {...workspaceAreaProps("home", 1, name)}
      role="main"
      className="relative flex h-dvh min-h-0 flex-col overflow-hidden overscroll-y-none"
    >
      <WorkspacePageHeader electron={isElectron}>
        <h1 className="flex min-w-0 items-center gap-2 truncate font-medium text-foreground text-sm">
          <FwaiPluginIcon
            icon={plugin?.manifest?.icon}
            className="size-4 shrink-0 text-muted-foreground"
          />
          <span className="truncate">{name}</span>
        </h1>
        <Button
          className="ms-auto"
          size="icon-sm"
          variant="ghost"
          aria-label={gt`Manage plugins`}
          render={<Link {...fwaiPluginSettingsPath(props.environmentId)} />}
        >
          <Settings2Icon />
        </Button>
      </WorkspacePageHeader>
      <div className="min-h-0 flex-1">
        {plugin !== undefined &&
        isFwaiPluginOpenable(plugin) &&
        plugin.activeRevision !== null &&
        plugin.manifest !== null ? (
          <FwaiPluginFrame
            key={`${props.environmentId}:${plugin.id}:${plugin.activeRevision}`}
            environmentId={props.environmentId}
            plugin={{ ...plugin, activeRevision: plugin.activeRevision, manifest: plugin.manifest }}
          />
        ) : plugins === null && !shared ? null : (
          <p className="flex size-full items-center justify-center p-6 text-center text-muted-foreground text-sm">
            {plugin === undefined ? (
              <T>This plugin is not installed on this environment.</T>
            ) : plugin.integrityError !== null ? (
              <T>
                <Var>{name}</Var>'s files changed on disk. Install it again in Settings.
              </T>
            ) : !plugin.enabled ? (
              <T>
                <Var>{name}</Var> is turned off. Turn it on in Settings.
              </T>
            ) : (
              <T>
                <Var>{name}</Var> is waiting for your review in Settings.
              </T>
            )}
          </p>
        )}
      </div>
      <FwaiPluginWriteConfirmHost />
    </SidebarInset>
  );
}
