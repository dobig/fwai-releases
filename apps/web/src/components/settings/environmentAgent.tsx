// The parts of Settings → Agent both modes show: professional mode's own page is
// AgentSettingsPanel, general mode's is fwai/generalMode/AssistantSettings.
import { useAtomValue } from "@effect/atom-react";
import {
  chooseAgentModel,
  defaultAgentModel,
  findOrganizationMember,
  PERSONAL_AGENT_CONFINES_READS_DRIVERS,
  PERSONAL_AGENT_READ_ONLY_DRIVERS,
} from "@t3tools/client-runtime/sharing/personal-agent";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  EMPTY_PERSONAL_AGENT_PERMISSIONS,
  type EnvironmentId,
  type PersonalAgentPermissions,
  type PersonalAgentPermissionsPatch,
  type PersonalAgentState,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { msg, useMessages } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { failureCopy } from "~/fwai/knownCopy";
import { useAgentSwitch } from "~/fwai/generalMode/agentSwitch";
import { assistantUsedByHand } from "~/fwai/generalMode/assistantByHand";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useEnvironmentProviders } from "~/state/environments";
import { personalAgent } from "~/state/personalAgent";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { Colleague, useOrganizationDirectory } from "../sharing/colleagues";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";
import { toastAgentOperationFailure } from "../personalAgent/agentOperationToast";

/**
 * One environment's agent settings and every way to change them. They are read when shown, and
 * again when the agent starts or stops running here. Where it runs is the relay's to say.
 */
export function useEnvironmentAgent(environmentId: EnvironmentId) {
  const m = useMessages();
  const getState = useAtomCommand(serverEnvironment.getPersonalAgent, { reportFailure: false });
  const setEnabled = useAtomCommand(serverEnvironment.setPersonalAgentEnabled, {
    reportFailure: false,
  });
  const setPermissions = useAtomCommand(serverEnvironment.setPersonalAgentPermissions, {
    reportFailure: false,
  });
  const configure = useAtomCommand(serverEnvironment.configurePersonalAgent, {
    reportFailure: false,
  });
  const refreshRelay = useAtomCommand(personalAgent.refresh, { reportFailure: false });
  const providers = (useEnvironmentProviders().get(environmentId) ?? []).filter(
    (provider) =>
      provider.enabled &&
      provider.installed &&
      PERSONAL_AGENT_READ_ONLY_DRIVERS.has(provider.driver),
  );
  const [stored, setStored] = useState<PersonalAgentState | null>(null);
  const relay = useAtomValue(personalAgent.stateValueAtom);
  const { answered, enabled, runsHere } = useAgentSwitch(environmentId, stored, relay);
  const state = stored && { ...stored, enabled };
  const [draft, setDraft] = useState<PersonalAgentPermissions>(EMPTY_PERSONAL_AGENT_PERMISSIONS);
  const [instanceId, setInstanceId] = useState<string | null>(null);
  const [modelSlug, setModelSlug] = useState<string | null>(null);
  const [instructions, setInstructions] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** Counts the changes answered, to drop a read one of them overtook. */
  const answers = useRef(0);

  const apply = (result: Awaited<ReturnType<typeof getState>>) => {
    if (result._tag === "Success") {
      answers.current += 1;
      setStored(result.value);
      setDraft(result.value.permissions);
      setError(null);
    } else if (!isAtomCommandInterrupted(result)) {
      setError(
        failureCopy(squashAtomCommandFailure(result), m, m(msg("Could not read the agent."))),
      );
    }
  };
  /** A read behind what the page shows: it keeps permissions being edited, and may fail quietly. */
  const applyRead = useEffectEvent((result: Awaited<ReturnType<typeof getState>>) => {
    if (stored === null) return apply(result);
    if (result._tag !== "Success") return;
    setStored(result.value);
    if (Equal.equals(draft, stored.permissions)) setDraft(result.value.permissions);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the agent's settings from the chosen environment when it is shown and when the agent moves
  useEffect(() => {
    let current = true;
    const before = answers.current;
    void getState({ environmentId, input: {} }).then((result) => {
      // A change answered meanwhile is newer than this read.
      if (current && answers.current === before) applyRead(result);
    });
    return () => {
      current = false;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- `runsHere`: a move may have changed what is stored here
  }, [getState, environmentId, runsHere]);

  const { provider: chosen, model } = chooseAgentModel(
    providers,
    { instanceId, model: modelSlug },
    state,
  );

  /** Applies at once while the agent runs; otherwise it is used when the agent is turned on. */
  const switchModel = async (nextInstanceId: ProviderInstanceId, nextModel: string | undefined) => {
    if (!state?.enabled || nextModel === undefined) return;
    setBusy(true);
    const result = await configure({
      environmentId,
      input: { modelSelection: { instanceId: nextInstanceId, model: nextModel } },
    });
    setBusy(false);
    apply(result);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: m(msg("Could not switch the agent's model")),
        description: failureCopy(squashAtomCommandFailure(result), m, m(msg("Try again."))),
      });
    }
  };

  const saveInstructions = async () => {
    if (instructions === null) return;
    assistantUsedByHand();
    setBusy(true);
    const result = await configure({ environmentId, input: { instructions } });
    setBusy(false);
    apply(result);
    if (result._tag === "Success") {
      setInstructions(null);
      toastManager.add({ type: "success", title: m(msg("Instructions saved")) });
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: m(msg("Could not save the setting")),
        description: failureCopy(squashAtomCommandFailure(result), m, m(msg("Try again."))),
      });
    }
  };

  /** Resolves to whether it changed. */
  const toggle = async (next: boolean) => {
    assistantUsedByHand();
    setBusy(true);
    const result = await setEnabled({
      environmentId,
      input: {
        enabled: next,
        ...(next && chosen !== undefined && model !== undefined
          ? { modelSelection: { instanceId: chosen.instanceId, model } }
          : {}),
      },
    });
    setBusy(false);
    apply(result);
    if (result._tag === "Success") {
      answered(result.value.enabled, appAtomRegistry.get(personalAgent.stateValueAtom).agent);
    }
    void refreshRelay();
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: next
          ? m(msg("Could not turn the agent on"))
          : m(msg("Could not turn the agent off")),
        description: failureCopy(squashAtomCommandFailure(result), m, m(msg("Try again."))),
      });
    }
    return result._tag === "Success";
  };

  const savePermissions = async (next: PersonalAgentPermissions) => {
    assistantUsedByHand();
    setBusy(true);
    const result = await setPermissions({ environmentId, input: next });
    setBusy(false);
    apply(result);
    if (result._tag === "Success")
      toastManager.add({ type: "success", title: m(msg("Permissions saved")) });
  };

  /** Changes only what general mode shows; the environment keeps the rest as it is stored. */
  const patchPermissions = async (patch: PersonalAgentPermissionsPatch) => {
    assistantUsedByHand();
    setBusy(true);
    let result = await configure({ environmentId, input: { permissions: patch } });
    if (result._tag === "Success") {
      const patched = { ...result.value.permissions, ...patch };
      // An environment too old to know the patch ignored it, and answered with what it has stored.
      if (!Equal.equals(patched, result.value.permissions)) {
        result = await setPermissions({ environmentId, input: patched });
      }
    }
    setBusy(false);
    if (result._tag === "Success") {
      apply(result);
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: m(msg("Could not save the setting")),
        description: failureCopy(squashAtomCommandFailure(result), m, m(msg("Try again."))),
      });
    }
  };

  const chooseProvider = (value: string) => {
    assistantUsedByHand();
    const next = providers.find((provider) => provider.instanceId === value);
    setInstanceId(value);
    setModelSlug(null);
    if (next !== undefined) void switchModel(next.instanceId, defaultAgentModel(next));
  };
  const chooseModel = (value: string) => {
    if (chosen === undefined) return;
    assistantUsedByHand();
    setModelSlug(value);
    void switchModel(chosen.instanceId, value);
  };

  return {
    state,
    /** Whether the agent runs here, also while this environment cannot be read. */
    enabled,
    error,
    busy,
    providers,
    chosen,
    model,
    draft,
    setDraft,
    instructions,
    setInstructions,
    toggle,
    saveInstructions,
    savePermissions,
    patchPermissions,
    chooseProvider,
    chooseModel,
  };
}

export function AgentModelRow({
  agent,
  codexNote,
}: {
  readonly agent: ReturnType<typeof useEnvironmentAgent>;
  /** Codex cannot confine reads; shown while it runs the agent. */
  readonly codexNote: string;
}) {
  const m = useMessages();
  const { chosen, model, providers } = agent;
  if (providers.length === 0) return null;
  return (
    <SettingsRow
      title={m(msg("Provider and model"))}
      description={
        chosen !== undefined && !PERSONAL_AGENT_CONFINES_READS_DRIVERS.has(chosen.driver)
          ? codexNote
          : undefined
      }
      control={
        <span className="flex gap-2">
          <Select
            value={chosen?.instanceId ?? ""}
            onValueChange={(value) => {
              if (value !== null) agent.chooseProvider(value);
            }}
          >
            <SelectTrigger aria-label={m(msg("Agent provider"))} className="w-32" size="sm">
              <SelectValue>{chosen?.displayName ?? chosen?.instanceId}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {providers.map((provider) => (
                <SelectItem key={provider.instanceId} value={provider.instanceId}>
                  {provider.displayName ?? provider.instanceId}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Select
            value={model ?? ""}
            onValueChange={(value) => {
              if (value !== null) agent.chooseModel(value);
            }}
          >
            <SelectTrigger aria-label={m(msg("Agent model"))} className="w-40" size="sm">
              <SelectValue>
                {chosen?.models.find((candidate) => candidate.slug === model)?.name ?? model}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {(chosen?.models ?? []).map((candidate) => (
                <SelectItem key={candidate.slug} value={candidate.slug}>
                  {candidate.name}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </span>
      }
    />
  );
}

/** Who may not ask the agent, and the way to add someone. */
export function BlockedPeopleRows({ blocked }: { readonly blocked: ReadonlyArray<string> }) {
  const m = useMessages();
  const setBlocked = useAtomCommand(personalAgent.setBlocked, { reportFailure: false });
  const directory = useOrganizationDirectory();
  const [name, setName] = useState("");
  const block = async () => {
    if (directory === null) return;
    const member = await findOrganizationMember(directory, name);
    if (member === undefined) {
      toastManager.add({
        type: "error",
        title: m(msg`No one named "${{ name: name.trim() }}" in your organization`),
      });
      return;
    }
    const result = await setBlocked({ accountId: member.user_id, blocked: true });
    if (result._tag === "Success") setName("");
    toastAgentOperationFailure(result, m);
  };
  return (
    <>
      <SettingsRow
        title={m(msg("Block someone"))}
        control={
          <span className="flex gap-2">
            <Input
              aria-label={m(msg("Username to block"))}
              className="w-40"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={m(msg("username"))}
            />
            <Button
              size="sm"
              variant="outline"
              disabled={name.trim() === ""}
              onClick={() => void block()}
            >
              {m(msg("Block"))}
            </Button>
          </span>
        }
      />
      {blocked.map((accountId) => (
        <SettingsRow
          key={accountId}
          title={<Colleague userId={accountId} />}
          control={
            <Button
              size="sm"
              variant="ghost"
              onClick={() =>
                void setBlocked({ accountId, blocked: false }).then((result) =>
                  toastAgentOperationFailure(result, m),
                )
              }
            >
              {m(msg("Unblock"))}
            </Button>
          }
        />
      ))}
    </>
  );
}
