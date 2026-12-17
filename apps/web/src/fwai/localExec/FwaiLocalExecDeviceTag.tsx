// fwai: the small mark on a `run_on_local` command row naming the computer it ran on.
import { fwaiLocalExecCopy } from "@t3tools/client-runtime/state/fwai-local-exec";
import { fwaiLocalDeviceName } from "@t3tools/client-runtime/state/fwai-local-target";
import type { OrchestrationV2TurnItem, ScopedThreadRef, TurnItemId } from "@t3tools/contracts";
import { useMessages } from "gt-react";

import { useFwaiEnvironmentLabel } from "../localTarget/useFwaiEnvironmentLabel";
import { useFwaiLocalExecRowCard } from "./useFwaiLocalExecTimeline";

export function FwaiLocalExecDeviceTag(props: {
  readonly threadRef: ScopedThreadRef | null;
  readonly item: OrchestrationV2TurnItem | undefined;
}) {
  // Only command rows can be local commands; others never follow the cards.
  if (props.threadRef === null || props.item?.type !== "command_execution") return null;
  return <DeviceTag threadRef={props.threadRef} itemId={props.item.id} />;
}

function DeviceTag(props: { readonly threadRef: ScopedThreadRef; readonly itemId: TurnItemId }) {
  const m = useMessages();
  const card = useFwaiLocalExecRowCard(props.threadRef, props.itemId);
  const environmentLabel = useFwaiEnvironmentLabel();
  if (card === undefined) return null;
  return (
    <span
      className="max-w-40 shrink-0 truncate text-xs text-muted-foreground"
      data-fwai-local-exec={card.executionId}
    >
      {fwaiLocalExecCopy.onDevice(fwaiLocalDeviceName(card.device, environmentLabel), m)}
    </span>
  );
}
