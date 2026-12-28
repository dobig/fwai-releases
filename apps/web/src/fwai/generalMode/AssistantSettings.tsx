// fwai: Settings → Agent in general mode (dobig/fwai_code#831): the switch, notes and "ask me before
// replying"; the rest under Advanced. The per-project permissions and extra folders it leaves out
// keep their stored values and still apply.
import { useAtomValue } from "@effect/atom-react";
import { isSharedEnvironmentEntry } from "@t3tools/client-runtime/connection";
import { PERSONAL_AGENT_CODEX_READS } from "@t3tools/client-runtime/sharing/personal-agent";
import {
  FWAI_BOT_NAME,
  type EnvironmentId,
  type PersonalAgentPermissions,
} from "@t3tools/contracts";
import { T, msg, useGT, useMessages } from "gt-react";
import { type ReactNode, useState } from "react";

import { toastAgentOperationFailure } from "../../components/personalAgent/agentOperationToast";
import { AdvancedSettings } from "../../components/settings/AdvancedSettings";
import { SentAgentRequests } from "../../components/personalAgent/AgentRequestsCard";
import { OpenConversationRow } from "../../components/personalAgent/OpenConversationRow";
import {
  AgentModelRow,
  BlockedPeopleRows,
  useEnvironmentAgent,
} from "../../components/settings/environmentAgent";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "../../components/settings/settingsLayout";
import { useOrganizationDirectory } from "../../components/sharing/colleagues";
import { Button } from "../../components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { Switch } from "../../components/ui/switch";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { personalAgent } from "../../state/personalAgent";
import { useAtomCommand } from "../../state/use-atom-command";
import { AgentFigureSettings } from "../agentFigure/AgentFigureSettings";
import { shownComputer } from "./agentSwitch";
import { assistantUsedByHand } from "./assistantByHand";
import { AssistantNotes } from "./AssistantNotes";

/** The professional page's search row that leads into Advanced here. */
const ADVANCED_TARGETS = ["agent-blocked"];

export function AssistantSettings() {
  const gt = useGT();
  const signedIn = useOrganizationDirectory() !== null;
  const { agent } = useAtomValue(personalAgent.stateValueAtom);
  const { environments } = useEnvironments();
  const primary = usePrimaryEnvironmentId();
  const own = environments.filter((environment) => !isSharedEnvironmentEntry(environment.entry));
  const [selected, setSelected] = useState<EnvironmentId | null>(null);
  const environmentId = shownComputer(own, selected, agent, primary);
  return (
    <SettingsPageContainer>
      <SettingsSection id="personal-agent" title={FWAI_BOT_NAME}>
        {!signedIn ? (
          <SettingsRow title={gt`Sign in to use fwai Bot`} />
        ) : environmentId === null ? (
          <SettingsRow title={gt`Connect a computer to use fwai Bot`} />
        ) : (
          <AssistantRows
            key={environmentId}
            environmentId={environmentId}
            computers={own.map(({ environmentId: id, label }) => ({ id, label }))}
            onComputerChange={setSelected}
          />
        )}
        {signedIn ? <OpenConversationRow /> : null}
        {signedIn && agent !== null ? <AgentFigureSettings /> : null}
      </SettingsSection>
      {signedIn ? (
        <SettingsSection id="agent-sent-requests" title={gt`Questions you sent colleagues`}>
          <SentAgentRequests />
        </SettingsSection>
      ) : null}
    </SettingsPageContainer>
  );
}

function AssistantRows({
  environmentId,
  computers,
  onComputerChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly computers: ReadonlyArray<{ readonly id: EnvironmentId; readonly label: string }>;
  readonly onComputerChange: (next: EnvironmentId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const settings = useEnvironmentAgent(environmentId);
  const { agent, blocked } = useAtomValue(personalAgent.stateValueAtom);
  const disable = useAtomCommand(personalAgent.disable, { reportFailure: false });
  const { enabled, error, providers, state } = settings;
  const [turningOff, setTurningOff] = useState(false);
  const busy = settings.busy || turningOff;
  const elsewhere =
    enabled || agent === null || agent.environmentId === environmentId
      ? null
      : (computers.find((computer) => computer.id === agent.environmentId)?.label ??
        gt`another computer`);
  const canTurnOn = state !== null && state.relayLinked && providers.length > 0;
  const description =
    error !== null && state === null
      ? error
      : state !== null && !state.relayLinked
        ? gt`Link this computer to fwai Connect first.`
        : state !== null && providers.length === 0
          ? gt`Needs Codex or Claude on this computer.`
          : elsewhere !== null
            ? gt`On in ${{ computer: elsewhere }}. Turning it on here moves it.`
            : undefined;
  // Turning off through the relay works while the computer it runs on cannot be reached.
  const turnOffByRelay = async () => {
    assistantUsedByHand();
    setTurningOff(true);
    const result = await disable();
    setTurningOff(false);
    toastAgentOperationFailure(result, m, {
      title: m(msg("Could not turn the agent off")),
      fallback: m(msg("Try again.")),
    });
  };
  const toggle = async (checked: boolean) => {
    if (!checked && (state === null || !state.relayLinked)) return turnOffByRelay();
    await settings.toggle(checked);
  };
  const change = (patch: Partial<Pick<PersonalAgentPermissions, "handle" | "reply" | "share">>) =>
    void settings.patchPermissions(patch);
  return (
    <>
      <SettingsRow
        title={FWAI_BOT_NAME}
        description={description}
        control={
          <Switch
            aria-label={FWAI_BOT_NAME}
            checked={enabled}
            disabled={busy || (!enabled && !canTurnOn)}
            onCheckedChange={(checked) => void toggle(Boolean(checked))}
          />
        }
      />
      <AssistantNotes
        enabled={enabled}
        stored={state?.instructions ?? null}
        draft={settings.instructions}
        busy={busy}
        onDraft={(next) => {
          // The page stays on this computer: following the assistant would drop the notes.
          onComputerChange(environmentId);
          settings.setInstructions(next);
        }}
        onSave={() => void settings.saveInstructions()}
      />
      {state !== null && enabled && state.asksBeforeHandling === true ? (
        <SwitchRow
          title={gt`Ask me before handling a colleague's request`}
          description={<T>When off, it starts on a request as soon as it arrives.</T>}
          checked={state.permissions.handle === "ask"}
          disabled={busy}
          onChange={(ask) => change({ handle: ask ? "ask" : "auto" })}
        />
      ) : null}
      {state !== null && enabled ? (
        <SwitchRow
          title={gt`Ask me before replying`}
          description={<T>When off, it may reply to colleagues by itself.</T>}
          checked={state.permissions.reply === "ask"}
          disabled={busy}
          onChange={(ask) => change({ reply: ask ? "ask" : "auto" })}
        />
      ) : null}
      <AdvancedSettings targetIds={ADVANCED_TARGETS}>
        {computers.length > 1 || elsewhere !== null ? (
          <SettingsRow
            title={<T>Computer it runs on</T>}
            control={
              <span className="flex gap-2">
                {elsewhere !== null ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void turnOffByRelay()}
                  >
                    <T>Turn off</T>
                  </Button>
                ) : null}
                <ComputerSelect
                  computers={computers}
                  value={environmentId}
                  onChange={onComputerChange}
                />
              </span>
            }
          />
        ) : null}
        {state === null ? null : (
          <>
            <AgentModelRow agent={settings} codexNote={m(PERSONAL_AGENT_CODEX_READS)} />
            <SwitchRow
              title={gt`Share chats with colleagues`}
              description={<T>It asks you each time before sharing.</T>}
              checked={state.permissions.share === "ask"}
              disabled={busy}
              onChange={(share) => change({ share: share ? "ask" : "deny" })}
            />
            <SwitchRow
              title={gt`Use its notes about colleagues`}
              checked={state.permissions.readMemory}
              disabled={busy}
              onChange={(readMemory) => void settings.patchPermissions({ readMemory })}
            />
            <SwitchRow
              title={gt`Use earlier requests from the same colleague`}
              checked={state.permissions.usePriorRequests}
              disabled={busy}
              onChange={(usePriorRequests) => void settings.patchPermissions({ usePriorRequests })}
            />
          </>
        )}
        <SettingsRow id="agent-blocked" title={<T>Blocked colleagues</T>} />
        <BlockedPeopleRows blocked={blocked} />
      </AdvancedSettings>
    </>
  );
}

function SwitchRow(props: {
  readonly title: string;
  readonly description?: ReactNode;
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly onChange: (next: boolean) => void;
}) {
  return (
    <SettingsRow
      title={props.title}
      description={props.description}
      control={
        <Switch
          aria-label={props.title}
          checked={props.checked}
          disabled={props.disabled}
          onCheckedChange={(checked) => props.onChange(Boolean(checked))}
        />
      }
    />
  );
}

function ComputerSelect(props: {
  readonly computers: ReadonlyArray<{ readonly id: EnvironmentId; readonly label: string }>;
  readonly value: EnvironmentId;
  readonly onChange: (next: EnvironmentId) => void;
}) {
  const gt = useGT();
  return (
    <Select
      value={props.value}
      onValueChange={(value) => {
        if (value !== null) props.onChange(value);
      }}
    >
      <SelectTrigger aria-label={gt`Computer it runs on`} className="w-48" size="sm">
        <SelectValue>
          {props.computers.find((computer) => computer.id === props.value)?.label}
        </SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {props.computers.map((computer) => (
          <SelectItem key={computer.id} value={computer.id}>
            {computer.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
