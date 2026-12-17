// fwai: above the composer of a cloud environment's thread, the computer its turns run local
// commands on. Phones and browsers pick one; a desktop always runs them on itself.
import { useAtomValue } from "@effect/atom-react";
import {
  type FwaiDesktopLocalTarget,
  type FwaiLocalTargetSelection,
  fwaiCloudDevices,
  fwaiDefaultLocalTarget,
  fwaiDesktopLocalTarget,
  fwaiDesktopLocalTargetText,
  fwaiLocalTargetChoices,
  fwaiLocalTargetLabel,
  fwaiLocalTargetOptionText,
  fwaiLocalTargetUnavailableText,
  setFwaiLocalTarget,
} from "@t3tools/client-runtime/state/fwai-local-target";
import type { EnvironmentId, FwaiLocalDeviceId, ThreadId } from "@t3tools/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon, LaptopIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "../../components/ui/button";
import {
  Menu,
  MenuItemDetail,
  MenuItemLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "../../components/ui/menu";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { isSharedEnvironmentAtom } from "../../state/sharing";
import { fwaiLocalTarget as fwaiLocalTargetAtoms } from "../localExec/localExecState";
import { useFwaiEnvironmentLabel } from "./useFwaiEnvironmentLabel";

const NO_INPUT = {};

interface BarProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** Where the thread's turns start in the cloud; null for a worktree not made yet. */
  readonly cwd: string | null;
  /** The computer the thread remembers. */
  readonly remembered: FwaiLocalDeviceId | null;
}

/** Nothing for collaborators: only the owner's turns run commands on the owner's computers. */
export function FwaiLocalTargetBar(props: BarProps & { readonly canOperateThread: boolean }) {
  const shared = useAtomValue(isSharedEnvironmentAtom(props.environmentId));
  if (shared || !props.canOperateThread) return null;
  // One thread's pick never carries over: the composer stays mounted across threads.
  return <CloudOnly key={`${props.environmentId}:${props.threadId}`} {...props} />;
}

function CloudOnly(props: BarProps) {
  const result = useAtomValue(
    fwaiLocalTargetAtoms.devices({ environmentId: props.environmentId, input: NO_INPUT }),
  );
  const devices = fwaiCloudDevices(AsyncResult.isSuccess(result) ? result.value : null);
  if (devices === null) return null;
  return typeof window !== "undefined" && window.desktopBridge ? (
    <DesktopTarget {...props} />
  ) : (
    <PickedTarget {...props} devices={devices} />
  );
}

/** Keeps the send path's computer in step with what the bar shows. */
function useSelection(props: BarProps, deviceId: FwaiLocalDeviceId | null) {
  const { environmentId, threadId, remembered } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- every send path reads the computer from a store outside React (operations/fwaiLocalTarget)
  useEffect(() => {
    const selection: FwaiLocalTargetSelection | null =
      deviceId === null ? null : { deviceId, remembered };
    setFwaiLocalTarget(environmentId, threadId, selection);
  }, [environmentId, threadId, deviceId, remembered]);
}

function Notice({ children }: { readonly children: string }) {
  return (
    <div className="flex min-w-0 items-center gap-1.5 px-3 pt-2 text-muted-foreground text-xs">
      <LaptopIcon aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="min-w-0 truncate">{children}</span>
    </div>
  );
}

function DesktopTarget(props: BarProps) {
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  return localEnvironmentId === null ? (
    <DesktopNotice {...props} target={{ type: "no-local-environment" }} />
  ) : (
    <DesktopLocalDevice {...props} localEnvironmentId={localEnvironmentId} />
  );
}

function DesktopLocalDevice(props: BarProps & { readonly localEnvironmentId: EnvironmentId }) {
  const result = useAtomValue(
    fwaiLocalTargetAtoms.localDevice({ environmentId: props.localEnvironmentId, input: NO_INPUT }),
  );
  return (
    <DesktopNotice
      {...props}
      target={fwaiDesktopLocalTarget(
        AsyncResult.isSuccess(result) ? result.value : undefined,
        props.environmentId,
      )}
    />
  );
}

function DesktopNotice(props: BarProps & { readonly target: FwaiDesktopLocalTarget }) {
  const m = useMessages();
  const { target } = props;
  useSelection(props, "deviceId" in target ? target.deviceId : null);
  if (target.type === "loading") return null;
  return <Notice>{fwaiDesktopLocalTargetText(target, m)}</Notice>;
}

function PickedTarget(
  props: BarProps & { readonly devices: Parameters<typeof fwaiLocalTargetChoices>[0] },
) {
  const gt = useGT();
  const m = useMessages();
  const [picked, setPicked] = useState<FwaiLocalDeviceId | null>(null);
  const environmentLabel = useFwaiEnvironmentLabel();
  const choices = fwaiLocalTargetChoices(props.devices, props.cwd, environmentLabel);
  const selected = fwaiDefaultLocalTarget(choices.options, {
    picked,
    remembered: props.remembered,
  });
  useSelection(props, selected?.deviceId ?? null);
  if (choices.unavailable !== null) {
    return <Notice>{fwaiLocalTargetUnavailableText(choices.unavailable, m)}</Notice>;
  }
  if (selected === null) return null;
  return (
    <div className="flex min-w-0 items-center px-2 pt-1.5">
      <Menu>
        <MenuTrigger
          render={
            <Button
              size="xs"
              variant="ghost-muted"
              className="min-w-0"
              aria-label={gt`Computer that runs local commands`}
            />
          }
        >
          <LaptopIcon aria-hidden="true" />
          <span className="min-w-0 truncate">{fwaiLocalTargetLabel(selected.name, m)}</span>
          <span className="shrink-0 text-muted-foreground/70">
            {fwaiLocalTargetOptionText(selected, m)}
          </span>
          <ChevronDownIcon aria-hidden="true" />
        </MenuTrigger>
        <MenuPopup align="start">
          <MenuRadioGroup
            value={selected.deviceId}
            onValueChange={(value) => setPicked(value as FwaiLocalDeviceId)}
          >
            {choices.options.map((option) => (
              <MenuRadioItem key={option.deviceId} value={option.deviceId}>
                <MenuItemLabel>{option.name}</MenuItemLabel>
                <MenuItemDetail>{fwaiLocalTargetOptionText(option, m)}</MenuItemDetail>
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>
    </div>
  );
}
