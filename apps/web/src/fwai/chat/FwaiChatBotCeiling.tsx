// fwai: the machine ceiling of an environment's group AIs on web and desktop: one per environment,
// read and changed only by its owner's own connected session. Settings → Chat edits it; the AI
// editors and permission cards read it and add to it what the owner grants past it.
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
  chatBotCeilingUnconfirmed,
  chatBotPickerCountText,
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
import { useMessages } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { useEffect, useEffectEvent, useState } from "react";

import { cn } from "~/lib/utils";
import { chatBotsState } from "~/state/chat";
import { useConnectedEnvironmentIds, useEnvironment, useEnvironments } from "~/state/environments";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { environmentSessionStatesAtom, useEnvironmentsWithScope } from "~/state/session";
import { serverEnvironment } from "~/state/server";
import { isSharedEnvironmentAtom } from "~/state/sharing";
import { useAtomCommand } from "~/state/use-atom-command";
import { SettingsSection } from "../../components/settings/settingsLayout";
import { useSearchableSetting } from "../../components/settings/settingsSearch";
import { Button } from "../../components/ui/button";
import { Switch } from "../../components/ui/switch";
import { PermissionPicker } from "./FwaiPermissionPicker";

/**
 * The client may change what the environment lets its group AIs do: connected to it, as its owner
 * (never a shared environment) with access to grants.
 */
export function useBotMachineAccess(environmentId: EnvironmentId): boolean {
  const connected = useConnectedEnvironmentIds().includes(environmentId);
  const shared = useAtomValue(isSharedEnvironmentAtom(environmentId));
  const permitted = useAtomValue(
    serverEnvironment.setChatBotMachineCeiling.permissionAtom(environmentId),
  );
  return connected && !shared && permitted;
}

const NO_SETTINGS_ATOM = Atom.make<ServerSettings | null>(null);

/** The owner's other MCP servers on the environment, by name, for `fwai.mcp.external`. */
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
      <p className="px-4 py-3 text-xs text-muted-foreground">
        {m(CHAT_BOT_CEILING_COPY.loadFailed)}
      </p>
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
    <div className="flex flex-col gap-2 px-4 py-3" data-chat-bot-ceiling={props.environmentId}>
      {isDefault && !actions.canSave ? (
        <span className="text-xs text-muted-foreground">{m(CHAT_BOT_CEILING_COPY.isDefault)}</span>
      ) : null}
      <PermissionPicker
        rowAttribute="data-chat-bot-ceiling-permission"
        summary={
          <span
            className="text-xs text-muted-foreground tabular-nums"
            data-chat-bot-ceiling-count=""
          >
            {chatBotPickerCountText(granted.length, m)}
          </span>
        }
        granted={granted.map((item) => ({
          id: item.id,
          flags: item.flags,
          removable: true,
          extra:
            item.id === "fwai.mcp.external" ? (
              <div className="ms-1 mt-1 mb-1 flex flex-col gap-1">
                <span className="text-xs text-muted-foreground">
                  {m(CHAT_BOT_GRANT_COPY.mcpServers)}
                </span>
                {servers.length === 0 ? (
                  <span className="text-xs text-muted-foreground">
                    {m(CHAT_BOT_GRANT_COPY.noMcpServers)}
                  </span>
                ) : (
                  servers.map((name) => (
                    <label key={name} className="flex items-center gap-2 text-sm">
                      <Switch
                        size="sm"
                        checked={current.ceiling.mcpServers.includes(name)}
                        disabled={busy}
                        onCheckedChange={(on) =>
                          change(chatBotCeilingDraftWithServer(current, name, on))
                        }
                      />
                      {name}
                    </label>
                  ))
                )}
              </div>
            ) : null,
        }))}
        search={(filter) => chatBotCeilingPickerResults(current, filter, m)}
        sections={CEILING_SECTIONS}
        onAdd={(id) => change(chatBotCeilingDraftWith(current, id, true))}
        onRemove={(id) => change(chatBotCeilingDraftWith(current, id, false))}
        disabled={busy}
      />
      {error === null ? null : (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={busy || !actions.canReset}
          onClick={() => change(chatBotCeilingDraftDefault(current))}
        >
          {m(CHAT_BOT_CEILING_COPY.reset)}
        </Button>
        {actions.canSave ? (
          <Button size="sm" disabled={busy} onClick={() => void save()}>
            {m(
              busy
                ? CHAT_BOT_GRANT_COPY.saving
                : confirming
                  ? CHAT_BOT_CEILING_COPY.confirmHighRisk
                  : CHAT_BOT_CEILING_COPY.save,
            )}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The owner's environments that can run their group AIs: their own, never shared, with the access
 * to grants. Each keeps its own ceiling.
 */
export function useOwnEnvironments() {
  const { environments } = useEnvironments();
  const own = environments.filter((environment) => !isSharedEnvironmentEntry(environment.entry));
  const permitted = useEnvironmentsWithScope(own, AuthAccessWriteScope);
  return own.filter((environment) => permitted.has(environment.environmentId));
}

// Offline ones included: only a session that answered without the access to grants is left out.
const notDeniedAtom = Atom.family((idsKey: string) => {
  const ids = idsKey === "" ? [] : (idsKey.split("\n") as EnvironmentId[]);
  const states = environmentSessionStatesAtom(idsKey);
  return Atom.make((get) => {
    const results = get(states);
    return new Set(
      ids.filter((_, index) => !sessionDeniesScope(results[index]!, AuthAccessWriteScope)),
    );
  });
});

/** The environments Settings lists a ceiling for: the owner's own, reachable now or not. */
function useCeilingEnvironments() {
  const { environments } = useEnvironments();
  const own = environments.filter((environment) => !isSharedEnvironmentEntry(environment.entry));
  const listed = useAtomValue(
    notDeniedAtom(environmentIdsKey(own.map((environment) => environment.environmentId))),
  );
  return own.filter((environment) => listed.has(environment.environmentId));
}

/** How the owner calls an environment in copy about its ceiling. */
export function useEnvironmentName(environmentId: EnvironmentId): string {
  return useEnvironment(environmentId)?.label || environmentId;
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
    <div
      className="border-t border-border first:border-t-0"
      data-chat-bot-ceiling-row={props.environmentId}
    >
      {props.only ? (
        <div className="flex items-baseline justify-between gap-2 px-4 pt-3">
          <span className="text-sm font-medium">{props.label}</span>
          <span className="text-xs text-muted-foreground">{summary}</span>
        </div>
      ) : (
        <button
          type="button"
          className="flex w-full items-center gap-2 px-4 py-3 text-left"
          aria-expanded={expanded && reachable}
          disabled={!reachable}
          onClick={() => setOpen((current) => !current)}
        >
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform",
              expanded && reachable ? "rotate-90" : undefined,
            )}
          />
          <span className="min-w-0 flex-1 text-sm font-medium">{props.label}</span>
          <span className="text-xs text-muted-foreground">{summary}</span>
        </button>
      )}
      {reachable && expanded ? <CeilingEditor environmentId={props.environmentId} /> : null}
    </div>
  );
}

/**
 * Settings → Chat: the ceiling of each environment of the owner's that can run group AIs, one row
 * each; the client itself is none of them.
 */
export function FwaiChatBotCeilingSettings() {
  const m = useMessages();
  const own = useCeilingEnvironments();
  const row = useSearchableSetting()("group-ai-ceilings");
  return (
    <SettingsSection id={row.id} title={row.title}>
      <p className="px-4 pt-3 pb-1 text-xs text-muted-foreground">
        {m(own.length === 0 ? CHAT_BOT_CEILING_COPY.noEnvironments : CHAT_BOT_CEILING_COPY.detail)}
      </p>
      {own.map((environment) => (
        <EnvironmentCeilingRow
          key={environment.environmentId}
          environmentId={environment.environmentId}
          label={environment.label || environment.environmentId}
          only={own.length === 1}
        />
      ))}
    </SettingsSection>
  );
}
