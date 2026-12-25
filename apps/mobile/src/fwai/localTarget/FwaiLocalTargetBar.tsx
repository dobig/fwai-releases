// fwai: above the composer of a cloud environment's thread, and of a new thread's draft, the
// computer its turns run local commands on. The phone picks one of the account's desktops.
import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  fwaiCloudDevices,
  fwaiDefaultLocalTarget,
  fwaiLocalTargetChoices,
  fwaiLocalTargetFor,
  fwaiLocalTargetLabel,
  fwaiLocalTargetOptionText,
  fwaiLocalTargetUnavailableText,
  fwaiThreadLocalCwd,
  setFwaiLocalTarget,
} from "@t3tools/client-runtime/state/fwai-local-target";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type FwaiKnownLocalDevice,
  type FwaiLocalDeviceId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { useProject, useQuietThreadShell } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { useIsSharedEnvironment } from "../../state/sharing";
import { useQuietThreadStructure } from "../../state/use-thread-detail";
import { fwaiLocalTarget as fwaiLocalTargetAtoms } from "../localExec/localExecState";
import { useFwaiEnvironmentLabel } from "./useFwaiEnvironmentLabel";

const NO_INPUT = {};

/** Only the owner's turns run commands on the owner's computers; collaborators see nothing. */
function useOwnsEnvironment(environmentId: EnvironmentId | null) {
  const shared = useIsSharedEnvironment(environmentId);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  return environmentId !== null && !shared && canOperate;
}

export function FwaiLocalTargetBar(props: { readonly threadRef: ScopedThreadRef | null }) {
  const { threadRef } = props;
  const owns = useOwnsEnvironment(threadRef?.environmentId ?? null);
  return threadRef === null || !owns ? null : <ThreadTarget threadRef={threadRef} />;
}

function ThreadTarget(props: { readonly threadRef: ScopedThreadRef }) {
  const { threadRef } = props;
  const shell = useQuietThreadShell(threadRef);
  const project = useProject(
    shell ? scopeProjectRef(threadRef.environmentId, shell.projectId) : null,
  );
  const remembered = useQuietThreadStructure(threadRef)?.projection.thread.fwaiLocalTarget ?? null;
  return (
    <CloudOnly
      key={`${threadRef.environmentId}:${threadRef.threadId}`}
      environmentId={threadRef.environmentId}
      threadId={threadRef.threadId}
      cwd={fwaiThreadLocalCwd({
        workspaceRoot: project?.workspaceRoot,
        worktreePath: shell?.worktreePath,
        newWorktree: false,
      })}
      remembered={remembered}
    />
  );
}

/** A new thread's draft, before its first message: the computer that first turn runs on. */
export function FwaiDraftLocalTargetBar(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string;
  /** A worktree that exists; a new one is made at launch, so no computer has it synced yet. */
  readonly worktreePath: string | null;
  readonly newWorktree: boolean;
}) {
  const owns = useOwnsEnvironment(props.environmentId);
  return owns ? (
    <CloudOnly
      key={`${props.environmentId}:${props.threadId}`}
      environmentId={props.environmentId}
      threadId={props.threadId}
      cwd={fwaiThreadLocalCwd(props)}
      remembered={null}
    />
  ) : null;
}

/** Keyed by thread: one thread's pick never carries over to another. */
interface TargetProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** Where the thread's turns start in the cloud; null for a worktree not made yet. */
  readonly cwd: string | null;
  /** The computer the thread remembers. */
  readonly remembered: FwaiLocalDeviceId | null;
}

function CloudOnly(props: TargetProps) {
  const result = useAtomValue(
    fwaiLocalTargetAtoms.devices({ environmentId: props.environmentId, input: NO_INPUT }),
  );
  const devices = fwaiCloudDevices(AsyncResult.isSuccess(result) ? result.value : null);
  return devices === null ? null : <Picker {...props} devices={devices} />;
}

function Picker(props: TargetProps & { readonly devices: ReadonlyArray<FwaiKnownLocalDevice> }) {
  const { environmentId, threadId, remembered } = props;
  const gt = useGT();
  const m = useMessages();
  const [picked, setPicked] = useState<FwaiLocalDeviceId | null>(null);
  // The draft's pick, until the launched thread remembers it.
  const [carried] = useState(() => fwaiLocalTargetFor(environmentId, threadId)?.deviceId ?? null);
  const environmentLabel = useFwaiEnvironmentLabel();
  const choices = fwaiLocalTargetChoices(props.devices, props.cwd, environmentLabel);
  const selected = fwaiDefaultLocalTarget(choices.options, {
    picked,
    remembered: remembered ?? carried,
  });
  const deviceId = selected?.deviceId ?? null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- every send path, the outbox included, reads the computer from a store outside React (operations/fwaiLocalTarget)
  useEffect(() => {
    setFwaiLocalTarget(
      environmentId,
      threadId,
      deviceId === null ? null : { deviceId, remembered },
    );
  }, [environmentId, threadId, deviceId, remembered]);

  if (choices.unavailable !== null) {
    return (
      <Row>
        <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={2}>
          {fwaiLocalTargetUnavailableText(choices.unavailable, m)}
        </Text>
      </Row>
    );
  }
  if (selected === null) return null;
  const label = gt`Computer that runs local commands`;
  return (
    <Menu
      accessibilityLabel={label}
      title={label}
      actions={choices.options.map((option) => ({
        id: option.deviceId,
        title: option.name,
        subtitle: fwaiLocalTargetOptionText(option, m),
        state: option.deviceId === selected.deviceId ? ("on" as const) : ("off" as const),
      }))}
      onPressAction={({ nativeEvent }) => setPicked(nativeEvent.event as FwaiLocalDeviceId)}
    >
      <Row>
        <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
          {`${fwaiLocalTargetLabel(selected.name, m)} · ${fwaiLocalTargetOptionText(selected, m)}`}
        </Text>
        <SymbolView name="chevron.down" size={12} tintColorClassName="accent-foreground-muted" />
      </Row>
    </Menu>
  );
}

function Row(props: { readonly children: React.ReactNode }) {
  return (
    <View className="flex-row items-center gap-2 px-4 pb-2">
      <SymbolView name="laptopcomputer" size={12} tintColorClassName="accent-foreground-muted" />
      {props.children}
    </View>
  );
}
