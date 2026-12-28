import { useAtomValue } from "@effect/atom-react";
import { isSharedEnvironmentEntry } from "@t3tools/client-runtime/connection";
import {
  withExtraReadPath,
  withProjectGrant,
} from "@t3tools/client-runtime/sharing/personal-agent";
import {
  type PersonalAgentGrantMode,
  type PersonalAgentProjectCapability,
  PERSONAL_AGENT_INSTRUCTIONS_MAX_LENGTH,
  type EnvironmentId,
  type PersonalAgentPermissions,
  type ProjectId,
} from "@t3tools/contracts";
import { useState } from "react";
import { T, msg, useGT, useMessages, type Msg } from "gt-react";

import { AgentFigureSettings } from "~/fwai/agentFigure/AgentFigureSettings";
import { assistantUsedByHand } from "~/fwai/generalMode/assistantByHand";
import { useAssistantProjectKeys } from "~/fwai/generalMode/assistantProject";
import { isAssistantProject } from "~/fwai/generalMode/assistantProjectKeys";
import { AssistantSettings } from "~/fwai/generalMode/AssistantSettings";
import { useProfessionalMode } from "~/fwai/generalMode/professionalMode";
import { readLocalApi } from "~/localApi";
import { useProjects } from "~/state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
import { personalAgent } from "~/state/personalAgent";
import { useAtomCommand } from "~/state/use-atom-command";
import { AgentApprovalList } from "../personalAgent/AgentRequestCards";
import { OpenConversationRow } from "../personalAgent/OpenConversationRow";
import { useOrganizationDirectory } from "../sharing/colleagues";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { AgentModelRow, BlockedPeopleRows, useEnvironmentAgent } from "./environmentAgent";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { toastAgentOperationFailure } from "../personalAgent/agentOperationToast";

export function AgentSettingsPanel() {
  return useProfessionalMode() ? <ProfessionalAgentSettings /> : <AssistantSettings />;
}

function ProfessionalAgentSettings() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const signedIn = useOrganizationDirectory() !== null;
  const relayState = useAtomValue(personalAgent.stateValueAtom);
  const { environments } = useEnvironments();
  const own = environments.filter((environment) => !isSharedEnvironmentEntry(environment.entry));
  const primary = usePrimaryEnvironmentId();
  const [selected, setSelected] = useState<EnvironmentId | null>(null);
  const environmentId = selected ?? primary ?? own[0]?.environmentId ?? null;
  const agentLabel =
    relayState.agent === null
      ? null
      : (environments.find(
          (environment) => environment.environmentId === relayState.agent?.environmentId,
        )?.label ?? gt`another environment`);

  return (
    <SettingsPageContainer>
      <SettingsSection
        id={searchableSetting("personal-agent").id}
        title={searchableSetting("personal-agent").title}
      >
        {!signedIn ? (
          <SettingsRow title={gt`Sign in to use fwai Bot`} />
        ) : (
          <>
            <SettingsRow
              title={gt`Where it runs`}
              description={
                agentLabel === null
                  ? gt({ context: "the personal agent is off" })`Off`
                  : gt`On in ${{ environment: agentLabel }}`
              }
              control={relayState.agent !== null ? <RelayTurnOffButton /> : null}
            />
            <OpenConversationRow />
            {relayState.agent !== null ? <AgentFigureSettings /> : null}
            {own.length > 1 ? (
              <SettingsRow
                title={gt`Environment`}
                control={
                  <Select
                    value={environmentId ?? ""}
                    onValueChange={(value) => {
                      if (value !== null) setSelected(value as EnvironmentId);
                    }}
                  >
                    <SelectTrigger
                      aria-label={gt`Environment for the agent`}
                      className="w-48"
                      size="sm"
                    >
                      <SelectValue>
                        {
                          own.find((environment) => environment.environmentId === environmentId)
                            ?.label
                        }
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {own.map((environment) => (
                        <SelectItem
                          key={environment.environmentId}
                          value={environment.environmentId}
                        >
                          {environment.label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                }
              />
            ) : null}
            {environmentId === null ? null : (
              <EnvironmentAgentSettings key={environmentId} environmentId={environmentId} />
            )}
          </>
        )}
      </SettingsSection>
      {signedIn ? (
        <>
          <SettingsSection
            id={searchableSetting("agent-requests").id}
            title={searchableSetting("agent-requests").title}
          >
            <div className="px-4 py-3">
              <AgentApprovalList emptyText={gt`No requests waiting for you.`} />
            </div>
          </SettingsSection>
          <BlockedPeopleSection blocked={relayState.blocked} />
        </>
      ) : null}
    </SettingsPageContainer>
  );
}

/** Works from any device, even while the agent's environment is offline. */
function RelayTurnOffButton() {
  const m = useMessages();
  const disable = useAtomCommand(personalAgent.disable, { reportFailure: false });
  return (
    <Button
      size="sm"
      variant="outline"
      onClick={() => {
        assistantUsedByHand();
        void disable().then((result) =>
          toastAgentOperationFailure(result, m, {
            title: m(msg("Could not turn the agent off")),
            fallback: m(msg("Try again.")),
          }),
        );
      }}
    >
      <T>Turn off</T>
    </Button>
  );
}

function EnvironmentAgentSettings({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const agent = useEnvironmentAgent(environmentId);
  const { busy, draft, error, instructions, providers, setDraft, setInstructions, state } = agent;

  if (error !== null)
    return <SettingsRow title={gt`Could not read the agent`} description={error} />;
  if (state === null) return null;
  return (
    <>
      <SettingsRow
        title={gt`fwai Bot in this environment`}
        description={
          !state.relayLinked
            ? gt`Link this environment to fwai Connect first.`
            : providers.length === 0
              ? gt`Needs Codex or Claude in this environment.`
              : undefined
        }
        control={
          <Switch
            aria-label={gt`fwai Bot in this environment`}
            checked={state.enabled}
            disabled={busy || !state.relayLinked || providers.length === 0}
            onCheckedChange={(checked) => void agent.toggle(checked)}
          />
        }
      />
      <AgentModelRow
        agent={agent}
        codexNote={gt`On Codex, a colleague's request can read any file your account can, not only what you allow below.`}
      />
      <SettingsRow title={gt`Your instructions`}>
        <Textarea
          aria-label={gt`Your instructions for the agent`}
          maxLength={PERSONAL_AGENT_INSTRUCTIONS_MAX_LENGTH}
          value={instructions ?? state.instructions}
          placeholder={gt`e.g. I own the billing service. Point UI questions to @maria. Never share customer names.`}
          onChange={(event) => setInstructions(event.target.value)}
        />
        <div className="flex justify-end pt-2">
          <Button
            size="sm"
            disabled={busy || instructions === null || instructions === state.instructions}
            onClick={() => void agent.saveInstructions()}
          >
            <T>Save instructions</T>
          </Button>
        </div>
      </SettingsRow>
      <PermissionsEditor
        environmentId={environmentId}
        agentProjectId={state.projectId}
        value={draft}
        asksBeforeHandling={state.asksBeforeHandling === true}
        onChange={setDraft}
      />
      <SettingsRow
        title={gt`Save permissions`}
        control={
          <Button size="sm" disabled={busy} onClick={() => void agent.savePermissions(draft)}>
            <T>Save</T>
          </Button>
        }
      />
    </>
  );
}

const CAPABILITY_COLUMNS: ReadonlyArray<{
  readonly key: PersonalAgentProjectCapability;
  readonly label: string;
}> = [
  { key: "readFolder", label: msg("Read folder") },
  { key: "readThreads", label: msg("Read threads") },
  { key: "send", label: msg("Message threads") },
  { key: "start", label: msg("Start threads") },
];

const MODE_LABELS: Record<PersonalAgentGrantMode, string | Msg> = {
  auto: msg({ context: "permission: allowed without asking" })`Auto`,
  ask: msg({ context: "permission: ask the owner first" })`Ask`,
  deny: msg({ context: "permission: never allowed" })`Never`,
};
const INHERIT = "inherit";

function ModeSelect<M extends string>({
  label,
  value,
  modes,
  inheritLabel,
  onChange,
}: {
  readonly label: string;
  readonly value: M | typeof INHERIT;
  readonly modes: ReadonlyArray<M>;
  readonly inheritLabel?: string;
  readonly onChange: (next: M | typeof INHERIT) => void;
}) {
  const m = useMessages();
  const text = (mode: M | typeof INHERIT) =>
    mode === INHERIT ? (inheritLabel ?? "") : m(MODE_LABELS[mode as PersonalAgentGrantMode]);
  return (
    <Select<string>
      value={value}
      onValueChange={(next) => {
        if (next !== null) onChange(next as M | typeof INHERIT);
      }}
    >
      <SelectTrigger aria-label={label} className="w-24" size="sm">
        <SelectValue>{text(value)}</SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {inheritLabel === undefined ? null : (
          <SelectItem value={INHERIT}>{inheritLabel}</SelectItem>
        )}
        {modes.map((mode) => (
          <SelectItem key={mode} value={mode}>
            {text(mode)}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

const GRANT_MODES: ReadonlyArray<PersonalAgentGrantMode> = ["auto", "ask", "deny"];

/**
 * What a colleague's request may use. "All my projects" covers projects added later; a project
 * row overrides it per column.
 */
function PermissionsEditor({
  environmentId,
  agentProjectId,
  value,
  asksBeforeHandling,
  onChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly agentProjectId: ProjectId | null;
  readonly value: PermissionsDraft;
  readonly asksBeforeHandling: boolean;
  readonly onChange: (next: PermissionsDraft) => void;
}) {
  const gt = useGT();
  const agentProjects = useAssistantProjectKeys();
  const projects = useProjects().filter(
    (project) =>
      project.environmentId === environmentId &&
      project.id !== agentProjectId &&
      !isAssistantProject(project, agentProjects),
  );
  const m = useMessages();
  const [folder, setFolder] = useState("");
  const addFolder = (path: string) => {
    const next = withExtraReadPath(value, path);
    if (next === value) return;
    onChange(next);
    setFolder("");
  };
  const chooseFolder = async () => {
    const picked = await readLocalApi()
      ?.dialogs.pickFolder()
      .catch(() => null);
    if (picked) addFolder(picked);
  };
  const canPick = typeof window !== "undefined" && window.desktopBridge !== undefined;
  return (
    <>
      {asksBeforeHandling ? (
        <SettingsRow
          title={gt`Handle a colleague's request`}
          description={gt`Ask waits for you before fwai Bot reads or does anything for it.`}
          control={
            <ModeSelect
              label={gt`Handle a colleague's request`}
              value={value.handle ?? "auto"}
              modes={["auto", "ask"] as const}
              onChange={(mode) => mode !== INHERIT && onChange({ ...value, handle: mode })}
            />
          }
        />
      ) : null}
      <SettingsRow title={gt`Projects`}>
        <table className="mt-1 w-full text-sm">
          <thead>
            <tr className="text-muted-foreground">
              <th className="py-1 text-left font-normal" />
              {CAPABILITY_COLUMNS.map((column) => (
                <th key={column.key} className="px-1 py-1 text-left font-normal">
                  {m(column.label)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr className="border-t">
              <td className="py-1 pr-2 font-medium">
                <T>All projects</T>
              </td>
              {CAPABILITY_COLUMNS.map((column) => (
                <td key={column.key} className="px-1 py-1">
                  <ModeSelect
                    label={gt`${{ capability: m(column.label) }}, all projects`}
                    value={value.allProjects[column.key]}
                    modes={GRANT_MODES}
                    onChange={(mode) =>
                      mode !== INHERIT &&
                      onChange({
                        ...value,
                        allProjects: { ...value.allProjects, [column.key]: mode },
                      })
                    }
                  />
                </td>
              ))}
            </tr>
            {projects.map((project) => {
              const own = value.projects.find((entry) => entry.projectId === project.id)?.grants;
              return (
                <tr key={project.id} className="border-t">
                  <td className="max-w-40 truncate py-1 pr-2">{project.title}</td>
                  {CAPABILITY_COLUMNS.map((column) => (
                    <td key={column.key} className="px-1 py-1">
                      <ModeSelect
                        label={gt`${{ capability: m(column.label) }}, ${{ project: project.title }}`}
                        value={own?.[column.key] ?? INHERIT}
                        modes={GRANT_MODES}
                        inheritLabel={`= ${m(MODE_LABELS[value.allProjects[column.key]])}`}
                        onChange={(mode) =>
                          onChange(withProjectGrant(value, project.id, column.key, mode))
                        }
                      />
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </SettingsRow>
      <SettingsRow
        title={gt`Reply to the colleague`}
        control={
          <ModeSelect
            label={gt`Reply to the colleague`}
            value={value.reply}
            modes={["auto", "ask"] as const}
            onChange={(mode) => mode !== INHERIT && onChange({ ...value, reply: mode })}
          />
        }
      />
      <SettingsRow
        title={gt`Share a thread`}
        control={
          <ModeSelect
            label={gt`Share a thread`}
            value={value.share}
            modes={["ask", "deny"] as const}
            onChange={(mode) => mode !== INHERIT && onChange({ ...value, share: mode })}
          />
        }
      />
      <SettingsRow
        title={gt`Use COLLEAGUES.md`}
        control={
          <Switch
            aria-label={gt`Use COLLEAGUES.md`}
            checked={value.readMemory}
            onCheckedChange={(on) => onChange({ ...value, readMemory: on })}
          />
        }
      />
      <SettingsRow
        title={gt`Earlier requests from the same colleague`}
        control={
          <Switch
            aria-label={gt`Earlier requests from the same colleague`}
            checked={value.usePriorRequests}
            onCheckedChange={(on) => onChange({ ...value, usePriorRequests: on })}
          />
        }
      />
      <SettingsRow title={gt`Other folders`}>
        <div className="flex flex-col gap-1 pt-1">
          {value.extraReadPaths.map((path) => (
            <div key={path} className="flex items-center gap-2 text-sm">
              <span className="min-w-0 flex-1 truncate font-mono">{path}</span>
              <Button
                size="xs"
                variant="ghost"
                onClick={() =>
                  onChange({
                    ...value,
                    extraReadPaths: value.extraReadPaths.filter((entry) => entry !== path),
                  })
                }
              >
                <T>Remove</T>
              </Button>
            </div>
          ))}
          <div className="flex gap-2">
            {canPick ? (
              <Button size="sm" variant="outline" onClick={() => void chooseFolder()}>
                <T>Choose…</T>
              </Button>
            ) : null}
            <Input
              aria-label={gt`Folder path`}
              className="flex-1"
              value={folder}
              placeholder="/absolute/path"
              onChange={(event) => setFolder(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") addFolder(folder);
              }}
            />
            <Button
              size="sm"
              variant="outline"
              disabled={!folder.trim().startsWith("/")}
              onClick={() => addFolder(folder)}
            >
              <T>Add</T>
            </Button>
          </div>
        </div>
      </SettingsRow>
    </>
  );
}

type PermissionsDraft = PersonalAgentPermissions;

function BlockedPeopleSection({ blocked }: { readonly blocked: ReadonlyArray<string> }) {
  const searchableSetting = useSearchableSetting();
  return (
    <SettingsSection
      id={searchableSetting("agent-blocked").id}
      title={searchableSetting("agent-blocked").title}
    >
      <BlockedPeopleRows blocked={blocked} />
    </SettingsSection>
  );
}
