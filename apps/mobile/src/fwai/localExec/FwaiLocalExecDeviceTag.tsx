// fwai: the small mark on a `run_on_local` command row naming the computer it ran on.
import { fwaiLocalExecCopy } from "@t3tools/client-runtime/state/fwai-local-exec";
import { fwaiLocalDeviceName } from "@t3tools/client-runtime/state/fwai-local-target";
import type { EnvironmentId, OrchestrationV2TurnItem } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { useFwaiEnvironmentLabel } from "../localTarget/useFwaiEnvironmentLabel";
import { useFwaiLocalExecRowCard } from "./useFwaiLocalExecRows";

type CommandItem = Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }>;

export function FwaiLocalExecDeviceTag(props: {
  readonly environmentId: EnvironmentId;
  readonly item: OrchestrationV2TurnItem;
}) {
  // Only command rows can be local commands; others never follow the cards.
  if (props.item.type !== "command_execution") return null;
  return <DeviceTag environmentId={props.environmentId} item={props.item} />;
}

function DeviceTag(props: { readonly environmentId: EnvironmentId; readonly item: CommandItem }) {
  const m = useMessages();
  const card = useFwaiLocalExecRowCard(props.environmentId, props.item.threadId, props.item.id);
  const environmentLabel = useFwaiEnvironmentLabel();
  if (card === undefined) return null;
  return (
    <Text numberOfLines={1} className="max-w-32 shrink-0 text-xs text-foreground-muted">
      {fwaiLocalExecCopy.onDevice(fwaiLocalDeviceName(card.device, environmentLabel), m)}
    </Text>
  );
}
