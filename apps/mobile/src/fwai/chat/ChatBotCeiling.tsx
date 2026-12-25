// fwai: the machine ceiling of an environment's group AIs on mobile: one per environment, read and
// changed only by its owner's own connected session. Settings → Chat edits it; the AI editors and
// permission cards read it and add to it what the owner grants past it.
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  CHAT_BOT_CEILING_COPY,
  CHAT_BOT_GRANT_COPY,
  type ChatBotCeilingDraft,
  chatBotCeilingCopy,
  chatBotCeilingDraft,
  chatBotCeilingDraftDefault,
  chatBotCeilingDraftWith,
  chatBotCeilingDraftWithServer,
  chatBotCeilingEditorActions,
  chatBotCeilingPickerGranted,
  chatBotCeilingPickerResults,
  chatBotPickerCountText,
  chatBotCeilingUnconfirmed,
  type ChatBotGrantSectionId,
} from "@t3tools/client-runtime/state/chat";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { isSharedEnvironmentEntry } from "@t3tools/client-runtime/connection";
import { sessionDeniesScope } from "@t3tools/client-runtime/state/session";
import {
  AuthAccessWriteScope,
  type ChatBotMachineCeiling,
  type EnvironmentId,
  type FwaiChatBotSetMachineCeilingInput,
  type ServerSettings,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useMemo, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { chatBotsState } from "../../state/chat";
import { useEnvironments } from "../../state/environments";
import { connectedEnvironmentIdsAtom, useEnvironmentPresentation } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { useIsSharedEnvironment } from "../../state/sharing";
import { useAtomCommand } from "../../state/use-atom-command";
import { PermissionPicker } from "./ChatPermissionPicker";

/**
 * The client may change what the environment lets its group AIs do: connected to it, as its owner
 * (never a shared environment) with access to grants.
 */
export function useBotMachineAccess(environmentId: EnvironmentId): boolean {
  const connected = useAtomValue(connectedEnvironmentIdsAtom).includes(environmentId);
  const shared = useIsSharedEnvironment(environmentId);
  const permitted = useAtomValue(
    serverEnvironment.setChatBotMachineCeiling.permissionAtom(environmentId),
  );
  return connected && !shared && permitted;
}

const NO_SETTINGS_ATOM = Atom.make<ServerSettings | null>(null);

export function useMcpServerNames(environmentId: EnvironmentId, enabled: boolean) {
  const settings = useAtomValue(
    enabled ? serverEnvironment.settingsValueAtom(environmentId) : NO_SETTINGS_ATOM,
  );
  return Object.entries(settings?.mcpServers ?? {})
    .filter(([, config]) => config !== null)
    .map(([name]) => name)
    .sort();
}

interface CeilingRead {
  readonly ceiling: ChatBotMachineCeiling | null;
  readonly isDefault: boolean;
}

// Each environment's ceiling as this client last read or wrote it, so a write shows at once and
// no editor loses its draft to a read in between.
export const machineCeilingCacheAtom = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make<CeilingRead | undefined>(undefined).pipe(Atom.keepAlive),
);
// Moves with each write, so a read begun before it cannot put the old ceiling back.
const ceilingWrites = new Map<EnvironmentId, number>();
const writesOf = (environmentId: EnvironmentId) => ceilingWrites.get(environmentId) ?? 0;

export interface MachineCeiling {
  /** Undefined while it is first read; null when it cannot be from here. */
  readonly ceiling: ChatBotMachineCeiling | null | undefined;
  readonly isDefault: boolean;
  /** Writes it; the environment's error, or null once written. */
  readonly write: (input: FwaiChatBotSetMachineCeilingInput) => Promise<unknown>;
  /** Reads it again, after something else here changed it (adding an AI). */
  readonly refresh: () => Promise<void>;
}

/** The environment's ceiling, read again on mount while `enabled` (the owner may reach it). */
export function useMachineCeiling(environmentId: EnvironmentId, enabled: boolean): MachineCeiling {
  const read = useAtomCommand(serverEnvironment.chatBotMachineCeiling, { reportFailure: false });
  const set = useAtomCommand(serverEnvironment.setChatBotMachineCeiling, { reportFailure: false });
  const cached = useAtomValue(machineCeilingCacheAtom(environmentId));
  const setCached = useAtomSet(machineCeilingCacheAtom(environmentId));
  const refresh = async () => {
    const writes = writesOf(environmentId);
    const result = await read({ environmentId, input: {} });
    if (writesOf(environmentId) !== writes) return;
    // A failed read keeps what was read before.
    setCached((current) =>
      result._tag === "Success" ? result.value : (current ?? { ceiling: null, isDefault: false }),
    );
  };
  // Takes the environment so that another one is read again.
  const readOnMount = useEffectEvent((_environmentId: EnvironmentId) => void refresh());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the ceiling lives on the environment, read once the client may reach it
  useEffect(() => {
    if (enabled) readOnMount(environmentId);
  }, [environmentId, enabled]);
  return {
    ceiling: !enabled ? null : cached?.ceiling,
    isDefault: enabled && cached?.isDefault === true,
    write: async (input) => {
      ceilingWrites.set(environmentId, writesOf(environmentId) + 1);
      const result = await set({ environmentId, input });
      if (result._tag === "Failure") return squashAtomCommandFailure(result) ?? "failed";
      setCached(result.value);
      return null;
    },
    refresh: async () => {
      ceilingWrites.set(environmentId, writesOf(environmentId) + 1);
      await refresh();
    },
  };
}

const CEILING_SECTIONS: ReadonlyArray<ChatBotGrantSectionId> = ["machineWork", "machineOps"];

function CeilingEditor(props: { readonly environmentId: EnvironmentId }) {
  const m = useMessages();
  const { ceiling, isDefault, write } = useMachineCeiling(props.environmentId, true);
  const [draft, setDraft] = useState<ChatBotCeilingDraft | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const servers = useMcpServerNames(props.environmentId, ceiling != null);
  if (ceiling === undefined) return null;
  if (ceiling === null) {
    return (
      <Text textRole="footnote" className="px-2 text-foreground-muted">
        {m(CHAT_BOT_CEILING_COPY.loadFailed)}
      </Text>
    );
  }
  const current = draft ?? chatBotCeilingDraft(ceiling);
  const change = (next: ChatBotCeilingDraft) => {
    setConfirming(false);
    setError(null);
    setDraft(next);
  };
  const unconfirmed = chatBotCeilingUnconfirmed(ceiling, current);
  const granted = chatBotCeilingPickerGranted(current);
  const actions = chatBotCeilingEditorActions(ceiling, draft, isDefault);
  const save = async () => {
    if (unconfirmed.length > 0 && !confirming) return setConfirming(true);
    setBusy(true);
    const failed = await write({
      ceiling: current.ceiling,
      confirmHighRisk: [...current.confirmed, ...unconfirmed],
    });
    setBusy(false);
    setConfirming(false);
    if (failed === null) setDraft(null);
    else setError(m(CHAT_BOT_CEILING_COPY.saveFailed));
  };
  return (
    <View className="gap-3">
      {isDefault && !actions.canSave ? (
        <Text textRole="footnote" className="px-2 text-foreground-muted">
          {m(CHAT_BOT_CEILING_COPY.isDefault)}
        </Text>
      ) : null}
      <PermissionPicker
        summary={chatBotPickerCountText(granted.length, m)}
        granted={granted.map((item) => ({
          id: item.id,
          flags: item.flags,
          removable: true,
          extra:
            item.id === "fwai.mcp.external" ? (
              servers.length === 0 ? (
                <View className="bg-grouped-card px-4 py-2.5">
                  <Text textRole="footnote" className="text-foreground-muted">
                    {m(CHAT_BOT_GRANT_COPY.noMcpServers)}
                  </Text>
                </View>
              ) : (
                servers.map((name) => (
                  <ListToggleRow
                    key={`server:${name}`}
                    label={name}
                    description={m(CHAT_BOT_GRANT_COPY.mcpServers)}
                    value={current.ceiling.mcpServers.includes(name)}
                    disabled={busy}
                    onValueChange={(on) => change(chatBotCeilingDraftWithServer(current, name, on))}
                  />
                ))
              )
            ) : null,
        }))}
        search={(filter) => chatBotCeilingPickerResults(current, filter, m)}
        sections={CEILING_SECTIONS}
        onAdd={(id) => change(chatBotCeilingDraftWith(current, id, true))}
        onRemove={(id) => change(chatBotCeilingDraftWith(current, id, false))}
        disabled={busy}
      />
      {error === null ? null : (
        <Text textRole="footnote" className="px-2 text-danger-foreground">
          {error}
        </Text>
      )}
      <Button
        label={m(CHAT_BOT_CEILING_COPY.reset)}
        tone="secondary"
        fullWidth
        disabled={busy || !actions.canReset}
        onPress={() => change(chatBotCeilingDraftDefault(current))}
      />
      {actions.canSave ? (
        <Button
          label={m(
            busy
              ? CHAT_BOT_GRANT_COPY.saving
              : confirming
                ? CHAT_BOT_CEILING_COPY.confirmHighRisk
                : CHAT_BOT_CEILING_COPY.save,
          )}
          tone="primary"
          fullWidth
          loading={busy}
          disabled={busy}
          onPress={() => void save()}
        />
      ) : null}
    </View>
  );
}

/**
 * The environments Settings lists a ceiling for: the owner's own, never shared, reachable now or
 * not; only a session that answered without the access to grants is left out.
 */
function useCeilingEnvironments() {
  const { environments } = useEnvironments();
  const own = useMemo(
    () => environments.filter((environment) => !isSharedEnvironmentEntry(environment.entry)),
    [environments],
  );
  const listed = useMemo(
    () =>
      Atom.make((get) =>
        own.filter(
          (environment) =>
            !sessionDeniesScope(
              get(environmentSession.sessionStateAtom(environment.environmentId)),
              AuthAccessWriteScope,
            ),
        ),
      ),
    [own],
  );
  return useAtomValue(listed);
}

/** How the owner calls an environment in copy about its ceiling. */
export function useEnvironmentName(environmentId: EnvironmentId): string {
  return (
    useEnvironmentPresentation(environmentId).presentation?.entry.target.label || environmentId
  );
}

function EnvironmentCeilingRow(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** The only environment: its editor shows at once. */
  readonly only: boolean;
}) {
  const m = useMessages();
  const reachable = useBotMachineAccess(props.environmentId);
  const state = useAtomValue(chatBotsState.stateAtom(props.environmentId));
  const bots =
    state?.bots.filter((bot) => bot.status !== "removed" && bot.status !== "invalid").length ??
    null;
  const [open, setOpen] = useState(false);
  const expanded = props.only || open;
  const summary = [
    ...(bots === null ? [] : [chatBotCeilingCopy.groupAis(bots, m)]),
    ...(reachable ? [] : [m(CHAT_BOT_CEILING_COPY.offline)]),
  ].join(" · ");
  return (
    <View className="gap-3">
      <ListSection>
        <ListActionRow
          icon={
            props.only || !reachable ? "desktopcomputer" : expanded ? "chevron.up" : "chevron.down"
          }
          label={props.label}
          {...(summary === "" ? {} : { description: summary })}
          disabled={!reachable || props.only}
          onPress={() => setOpen(!open)}
        />
      </ListSection>
      {reachable && expanded ? <CeilingEditor environmentId={props.environmentId} /> : null}
    </View>
  );
}

/**
 * Settings → Chat: the ceiling of each environment of the owner's that can run group AIs, one row
 * each; the phone itself is none of them.
 */
export function FwaiChatBotCeilingSettings() {
  const m = useMessages();
  const own = useCeilingEnvironments();
  return (
    <View className="gap-3">
      <View className="gap-1 px-2">
        <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
          {m(CHAT_BOT_CEILING_COPY.title)}
        </Text>
        <Text textRole="footnote" className="text-foreground-muted">
          {m(
            own.length === 0 ? CHAT_BOT_CEILING_COPY.noEnvironments : CHAT_BOT_CEILING_COPY.detail,
          )}
        </Text>
      </View>
      {own.map((environment) => (
        <EnvironmentCeilingRow
          key={environment.environmentId}
          environmentId={environment.environmentId}
          label={environment.label || environment.environmentId}
          only={own.length === 1}
        />
      ))}
    </View>
  );
}
