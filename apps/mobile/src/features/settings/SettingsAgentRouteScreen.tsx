import { useAtomValue } from "@effect/atom-react";
import type { MenuAction } from "@react-native-menu/menu";
import {
  chooseAgentModel,
  defaultAgentModel,
  findOrganizationMember,
  mayRunAgent,
  PERSONAL_AGENT_CODEX_READS,
  PERSONAL_AGENT_CONFINES_READS_DRIVERS,
  requestsForApproval,
  withExtraReadPath,
  withProjectGrant,
} from "@t3tools/client-runtime/sharing/personal-agent";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  EMPTY_PERSONAL_AGENT_PERMISSIONS,
  FWAI_BOT_NAME,
  PERSONAL_AGENT_INSTRUCTIONS_MAX_LENGTH,
  type EnvironmentId,
  type PersonalAgentGrantMode,
  type PersonalAgentPermissions,
  type PersonalAgentProjectCapability,
  type PersonalAgentState,
  type ProjectId,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";
import { Pressable, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import type { MessageResolver } from "../../i18n/messages";
import { useProjects } from "../../state/entities";
import { personalAgent, personalAgentWindowAtom } from "../../state/personalAgent";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  signedInFwaiUserId,
  useColleagueName,
  useFwaiAccount,
  useOrganizationDirectory,
} from "../cloud/fwaiAccount";
import { useAgentEnvironments, useOpenPersonalAgent } from "../personalAgent/personalAgentActions";
import { AgentApprovalList, SentRequestList } from "../threads/AgentRequestSections";
import { useBotQuotaChoice } from "../../fwai/botJobs/useBotQuotaChoice";
import { AgentFigureSettings } from "../../fwai/agentFigure/AgentFigureSettings";
import { useWithoutAgentProjects } from "../../fwai/personalAgent/agentProjects";
import { SettingsActionRow } from "./components/SettingsActionRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { alertAgentOperationFailure } from "../personalAgent/agentOperationAlert";

const failureMessage = (failure: unknown, fallback: string) =>
  failure instanceof Error && failure.message ? failure.message : fallback;

const INPUT_CLASS_NAME = "rounded-xl bg-subtle px-3 py-2.5 font-sans text-base text-foreground";

/** Settings → fwai Bot: the personal agent colleagues reach with /ask, and the requests it holds. */
export function SettingsAgentRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const signedIn = signedInFwaiUserId(useFwaiAccount()) !== null;
  return (
    <SettingsScreen title={FWAI_BOT_NAME}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {signedIn ? (
          <SignedInAgentSettings />
        ) : (
          <Text className="px-2 text-foreground-muted">{gt`Sign in to use fwai Bot`}</Text>
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function SignedInAgentSettings() {
  const gt = useGT();
  const relayState = useAtomValue(personalAgent.stateValueAtom);
  const environments = useAgentEnvironments();
  const presentationById = useAtomValue(environmentPresentations.presentationsAtom);
  const disable = useAtomCommand(personalAgent.disable, { reportFailure: false });
  const openAgent = useOpenPersonalAgent();
  const window = useAtomValue(personalAgentWindowAtom);
  const [selected, setSelected] = useState<EnvironmentId | null>(null);
  const environmentId =
    selected ??
    environments.find(
      (environment) => environment.environmentId === relayState.agent?.environmentId,
    )?.environmentId ??
    environments[0]?.environmentId ??
    null;
  const agentLabel =
    relayState.agent === null
      ? null
      : (presentationById.get(relayState.agent.environmentId)?.entry.target.label ??
        gt`another environment`);
  const turnOff = () =>
    void disable().then((result) =>
      alertAgentOperationFailure(result, gt`Could not turn the agent off`),
    );
  return (
    <>
      <SettingsSection title={FWAI_BOT_NAME}>
        <ListRowLayout
          label={gt`Where it runs`}
          detail={
            agentLabel === null
              ? gt({ context: "the personal agent is off" })`Off`
              : gt`On in ${{ environment: agentLabel }}`
          }
        />
        {relayState.agent !== null ? (
          <>
            <SettingsActionRow
              icon="text.bubble"
              label={gt`Open conversation`}
              onPress={openAgent}
            />
            <SettingsActionRow
              icon="stop.fill"
              label={gt`Turn off`}
              tone="danger"
              onPress={turnOff}
            />
          </>
        ) : window !== null ? (
          <SettingsActionRow icon="text.bubble" label={gt`Open conversation`} onPress={openAgent} />
        ) : null}
        {environments.length > 1 ? (
          <SelectRow
            label={gt`Environment`}
            value={
              environments.find((environment) => environment.environmentId === environmentId)
                ?.label ?? ""
            }
            actions={environments.map((environment) => ({
              id: environment.environmentId,
              title: environment.label,
              state: environment.environmentId === environmentId ? "on" : undefined,
            }))}
            onSelect={(id) =>
              setSelected(
                environments.find((environment) => environment.environmentId === id)
                  ?.environmentId ?? null,
              )
            }
          />
        ) : null}
      </SettingsSection>
      {relayState.agent !== null ? <AgentFigureSettings /> : null}
      {environmentId === null ? (
        <Text className="px-2 text-sm text-foreground-muted">
          {gt`Connect a computer to use fwai Bot`}
        </Text>
      ) : (
        <EnvironmentAgentSettings key={environmentId} environmentId={environmentId} />
      )}
      {requestsForApproval(relayState.inbox).length === 0 ? null : (
        <SettingsSection title={gt`Requests waiting for you`}>
          <View className="p-3">
            <AgentApprovalList />
          </View>
        </SettingsSection>
      )}
      {relayState.outbox.length === 0 ? null : (
        <SettingsSection title={gt`Requests you sent`}>
          <View className="p-3">
            <SentRequestList />
          </View>
        </SettingsSection>
      )}
      <BlockedPeopleSection blocked={relayState.blocked} />
    </>
  );
}

function EnvironmentAgentSettings({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const options = { reportFailure: false };
  const getState = useAtomCommand(serverEnvironment.getPersonalAgent, options);
  const setEnabled = useAtomCommand(serverEnvironment.setPersonalAgentEnabled, options);
  const setPermissions = useAtomCommand(serverEnvironment.setPersonalAgentPermissions, options);
  const configure = useAtomCommand(serverEnvironment.configurePersonalAgent, options);
  const refreshRelay = useAtomCommand(personalAgent.refresh, options);
  const providers = (
    useAtomValue(environmentPresentations.providersByEnvironmentAtom).get(environmentId) ?? []
  ).filter(mayRunAgent);
  const [state, setState] = useState<PersonalAgentState | null>(null);
  const [draft, setDraft] = useState<PersonalAgentPermissions>(EMPTY_PERSONAL_AGENT_PERMISSIONS);
  const [instanceId, setInstanceId] = useState<string | null>(null);
  const [modelSlug, setModelSlug] = useState<string | null>(null);
  const [instructions, setInstructions] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const apply = (result: AtomCommandResult<PersonalAgentState, unknown>) => {
    if (result._tag === "Success") {
      setState(result.value);
      setDraft(result.value.permissions);
      setError(null);
    } else if (!isAtomCommandInterrupted(result)) {
      setError(failureMessage(squashAtomCommandFailure(result), gt`Try again.`));
    }
  };
  const applyOnOpen = useEffectEvent(apply);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the agent's settings from the chosen environment when it is shown
  useEffect(() => {
    void getState({ environmentId, input: {} }).then(applyOnOpen);
  }, [getState, environmentId]);

  const { provider: chosen, model } = chooseAgentModel(
    providers,
    { instanceId, model: modelSlug },
    state,
  );

  const quota = useBotQuotaChoice(environmentId, state?.threadId ?? null, chosen?.driver);

  const run = async (
    command: () => Promise<AtomCommandResult<PersonalAgentState, unknown>>,
    failureTitle: string,
  ) => {
    setBusy(true);
    const result = await command();
    setBusy(false);
    apply(result);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(failureTitle, failureMessage(squashAtomCommandFailure(result), gt`Try again.`));
    }
    return result._tag === "Success";
  };

  /** Applies at once while the agent runs; otherwise it is used when the agent is turned on. */
  const switchModel = (nextInstanceId: ProviderInstanceId, nextModel: string | undefined) => {
    if (!state?.enabled || nextModel === undefined) return;
    void run(
      () =>
        configure({
          environmentId,
          input: { modelSelection: { instanceId: nextInstanceId, model: nextModel } },
        }),
      gt`Could not switch the agent's model`,
    );
  };

  const toggle = async (enabled: boolean) => {
    await run(
      () =>
        setEnabled({
          environmentId,
          input: {
            enabled,
            ...(enabled && chosen !== undefined && model !== undefined
              ? { modelSelection: { instanceId: chosen.instanceId, model } }
              : {}),
          },
        }),
      enabled ? gt`Could not turn the agent on` : gt`Could not turn the agent off`,
    );
    void refreshRelay();
  };

  const saveInstructions = async () => {
    if (instructions === null) return;
    const saved = await run(
      () => configure({ environmentId, input: { instructions } }),
      gt`Could not save the instructions`,
    );
    if (saved) setInstructions(null);
  };

  if (error !== null) {
    return (
      <SettingsSection title={gt`This environment`}>
        <ListRowLayout label={gt`Could not read the agent`} description={error} />
      </SettingsSection>
    );
  }
  if (state === null) return null;
  return (
    <>
      <SettingsSection
        title={gt`This environment`}
        footer={
          chosen !== undefined && !PERSONAL_AGENT_CONFINES_READS_DRIVERS.has(chosen.driver)
            ? m(PERSONAL_AGENT_CODEX_READS)
            : undefined
        }
      >
        <SettingsSwitchRow
          label={gt`fwai Bot in this environment`}
          subtitle={
            !state.relayLinked
              ? gt`Link this environment to fwai Connect first.`
              : providers.length === 0
                ? gt`Needs Codex or Claude in this environment.`
                : undefined
          }
          value={state.enabled}
          disabled={busy || !state.relayLinked || providers.length === 0}
          onValueChange={(enabled) => void toggle(enabled)}
        />
        {providers.length > 0 ? (
          <>
            <SelectRow
              label={gt`Provider`}
              value={chosen?.displayName ?? chosen?.instanceId ?? ""}
              disabled={busy}
              actions={providers.map((provider) => ({
                id: provider.instanceId,
                title: provider.displayName ?? provider.instanceId,
                state: provider.instanceId === chosen?.instanceId ? "on" : undefined,
              }))}
              onSelect={(id) => {
                const next = providers.find((provider) => provider.instanceId === id);
                if (next === undefined) return;
                setInstanceId(next.instanceId);
                setModelSlug(null);
                switchModel(next.instanceId, defaultAgentModel(next));
              }}
            />
            <SelectRow
              label={gt`Model`}
              value={
                chosen?.models.find((candidate) => candidate.slug === model)?.name ?? model ?? ""
              }
              disabled={busy}
              actions={(chosen?.models ?? []).map((candidate) => ({
                id: candidate.slug,
                title: candidate.name,
                state: candidate.slug === model ? "on" : undefined,
              }))}
              onSelect={(slug) => {
                if (chosen === undefined) return;
                setModelSlug(slug);
                switchModel(chosen.instanceId, slug);
              }}
            />
            {quota === null ? null : <SelectRow {...quota} />}
          </>
        ) : null}
      </SettingsSection>
      <SettingsSection title={gt`Your instructions`}>
        <View className="gap-3 p-3">
          <TextInput
            accessibilityLabel={gt`Your instructions for the agent`}
            maxLength={PERSONAL_AGENT_INSTRUCTIONS_MAX_LENGTH}
            value={instructions ?? state.instructions}
            onChangeText={setInstructions}
            multiline
            textAlignVertical="top"
            className={`max-h-60 min-h-24 ${INPUT_CLASS_NAME}`}
          />
          <Button
            label={gt`Save instructions`}
            tone="primary"
            loading={busy}
            disabled={instructions === null || instructions === state.instructions}
            onPress={() => void saveInstructions()}
          />
        </View>
      </SettingsSection>
      <PermissionsEditor
        environmentId={environmentId}
        agentProjectId={state.projectId}
        value={draft}
        asksBeforeHandling={state.asksBeforeHandling === true}
        onChange={setDraft}
      />
      <Button
        label={gt`Save permissions`}
        tone="primary"
        loading={busy}
        disabled={draft === state.permissions}
        onPress={() =>
          void run(
            () => setPermissions({ environmentId, input: draft }),
            gt`Could not save the permissions`,
          )
        }
      />
    </>
  );
}

const CAPABILITY_LABELS: ReadonlyArray<{
  readonly key: PersonalAgentProjectCapability;
  readonly label: string;
}> = [
  { key: "readFolder", label: msg("Read folder") },
  { key: "readThreads", label: msg("Read threads") },
  { key: "send", label: msg("Message threads") },
  { key: "start", label: msg("Start threads") },
];

const MODE_LABELS = {
  auto: msg({ context: "permission: allowed without asking" })`Auto`,
  ask: msg({ context: "permission: ask the owner first" })`Ask`,
  deny: msg({ context: "permission: never allowed" })`Never`,
} as const satisfies Record<PersonalAgentGrantMode, unknown>;
const GRANT_MODES: ReadonlyArray<PersonalAgentGrantMode> = ["auto", "ask", "deny"];

const modeActions = <Mode extends PersonalAgentGrantMode>(
  m: MessageResolver,
  modes: ReadonlyArray<Mode>,
  current: Mode,
): MenuAction[] =>
  modes.map((mode) => ({
    id: mode,
    title: m(MODE_LABELS[mode]),
    state: mode === current ? "on" : undefined,
  }));

/**
 * What a colleague's request may use. "All projects" covers projects added later; a project's
 * own choice overrides it per capability.
 */
function PermissionsEditor(props: {
  readonly environmentId: EnvironmentId;
  readonly agentProjectId: ProjectId | null;
  readonly value: PersonalAgentPermissions;
  readonly asksBeforeHandling: boolean;
  readonly onChange: (next: PersonalAgentPermissions) => void;
}) {
  const { value, onChange } = props;
  const gt = useGT();
  const m = useMessages();
  const projects = useWithoutAgentProjects(useProjects()).filter(
    (project) =>
      project.environmentId === props.environmentId && project.id !== props.agentProjectId,
  );
  const [folder, setFolder] = useState("");
  const addFolder = () => {
    const next = withExtraReadPath(value, folder);
    if (next === value) return;
    onChange(next);
    setFolder("");
  };
  return (
    <>
      {props.asksBeforeHandling ? (
        <SettingsSection title={gt`Requests`}>
          <SelectRow
            label={gt`Handle a colleague's request`}
            value={m(MODE_LABELS[value.handle ?? "auto"])}
            actions={modeActions(m, ["auto", "ask"] as const, value.handle ?? "auto")}
            onSelect={(mode) => onChange({ ...value, handle: mode as "auto" | "ask" })}
          />
        </SettingsSection>
      ) : null}
      <SettingsSection title={gt`All projects`}>
        {CAPABILITY_LABELS.map((capability) => (
          <SelectRow
            key={capability.key}
            label={m(capability.label)}
            value={m(MODE_LABELS[value.allProjects[capability.key]])}
            actions={modeActions(m, GRANT_MODES, value.allProjects[capability.key])}
            onSelect={(mode) =>
              onChange({
                ...value,
                allProjects: { ...value.allProjects, [capability.key]: mode },
              })
            }
          />
        ))}
      </SettingsSection>
      {projects.length > 0 ? (
        <SettingsSection title={gt`Projects`}>
          {projects.map((project) => {
            const own = value.projects.find((entry) => entry.projectId === project.id)?.grants;
            const overrides = CAPABILITY_LABELS.flatMap((capability) => {
              const mode = own?.[capability.key];
              return mode === undefined ? [] : [`${m(capability.label)}: ${m(MODE_LABELS[mode])}`];
            });
            return (
              <SelectRow
                key={project.id}
                label={project.title}
                value={overrides.length === 0 ? gt`Same as all projects` : overrides.join(", ")}
                actions={CAPABILITY_LABELS.map((capability) => {
                  const current = own?.[capability.key];
                  return {
                    id: capability.key,
                    title: m(capability.label),
                    subtitle: m(MODE_LABELS[current ?? value.allProjects[capability.key]]),
                    subactions: [
                      {
                        id: `${capability.key}:inherit`,
                        title: `${gt`Same as all projects`} · ${m(MODE_LABELS[value.allProjects[capability.key]])}`,
                        state: current === undefined ? "on" : undefined,
                      },
                      ...GRANT_MODES.map((mode) => ({
                        id: `${capability.key}:${mode}`,
                        title: m(MODE_LABELS[mode]),
                        state: current === mode ? ("on" as const) : undefined,
                      })),
                    ],
                  };
                })}
                onSelect={(id) => {
                  const [key, mode] = id.split(":") as [
                    PersonalAgentProjectCapability,
                    PersonalAgentGrantMode | "inherit",
                  ];
                  onChange(withProjectGrant(value, project.id, key, mode));
                }}
              />
            );
          })}
        </SettingsSection>
      ) : null}
      <SettingsSection title={gt`More permissions`}>
        <SelectRow
          label={gt`Reply to the colleague`}
          value={m(MODE_LABELS[value.reply])}
          actions={modeActions(m, ["auto", "ask"] as const, value.reply)}
          onSelect={(mode) => onChange({ ...value, reply: mode as typeof value.reply })}
        />
        <SelectRow
          label={gt`Share a thread`}
          value={m(MODE_LABELS[value.share])}
          actions={modeActions(m, ["ask", "deny"] as const, value.share)}
          onSelect={(mode) => onChange({ ...value, share: mode as typeof value.share })}
        />
        <SettingsSwitchRow
          label={gt`Use COLLEAGUES.md`}
          value={value.readMemory}
          onValueChange={(readMemory) => onChange({ ...value, readMemory })}
        />
        <SettingsSwitchRow
          label={gt`Earlier requests from the same colleague`}
          value={value.usePriorRequests}
          onValueChange={(usePriorRequests) => onChange({ ...value, usePriorRequests })}
        />
      </SettingsSection>
      <SettingsSection title={gt`Other folders`}>
        {value.extraReadPaths.map((path) => (
          <View key={path} className="flex-row items-center gap-3 px-4 py-2">
            <Text className="min-w-0 flex-1 font-mono text-sm text-foreground" numberOfLines={1}>
              {path}
            </Text>
            <Button
              label={gt`Remove`}
              tone="text"
              onPress={() =>
                onChange({
                  ...value,
                  extraReadPaths: value.extraReadPaths.filter((entry) => entry !== path),
                })
              }
            />
          </View>
        ))}
        <View className="flex-row items-center gap-2 p-3">
          <TextInput
            accessibilityLabel={gt`Folder path`}
            value={folder}
            placeholder="/absolute/path"
            placeholderTextColorClassName="accent-foreground-muted"
            autoCapitalize="none"
            autoCorrect={false}
            onChangeText={setFolder}
            onSubmitEditing={addFolder}
            className={`min-w-0 flex-1 ${INPUT_CLASS_NAME}`}
          />
          <Button
            label={gt`Add`}
            tone="secondary"
            disabled={!folder.trim().startsWith("/")}
            onPress={addFolder}
          />
        </View>
      </SettingsSection>
    </>
  );
}

function BlockedPeopleSection(props: { readonly blocked: ReadonlyArray<string> }) {
  const gt = useGT();
  const setBlocked = useAtomCommand(personalAgent.setBlocked, { reportFailure: false });
  const directory = useOrganizationDirectory();
  const [name, setName] = useState("");
  const block = async () => {
    if (directory === null) return;
    const member = await findOrganizationMember(directory, name);
    if (member === undefined) {
      Dialog.alert(gt`No one named "${{ name: name.trim() }}" in your organization`);
      return;
    }
    const result = await setBlocked({ accountId: member.user_id, blocked: true });
    if (result._tag === "Success") setName("");
    await alertAgentOperationFailure(result, gt`Could not block them`);
  };
  return (
    <SettingsSection title={gt`Blocked people`}>
      {props.blocked.map((accountId) => (
        <BlockedPersonRow
          key={accountId}
          accountId={accountId}
          onUnblock={() =>
            void setBlocked({ accountId, blocked: false }).then((result) =>
              alertAgentOperationFailure(result, gt`Could not unblock them`),
            )
          }
        />
      ))}
      <View className="flex-row items-center gap-2 p-3">
        <TextInput
          accessibilityLabel={gt`Username to block`}
          value={name}
          placeholder={gt`Username`}
          placeholderTextColorClassName="accent-foreground-muted"
          autoCapitalize="none"
          autoCorrect={false}
          onChangeText={setName}
          className={`min-w-0 flex-1 ${INPUT_CLASS_NAME}`}
        />
        <Button
          label={gt`Block`}
          tone="secondary"
          disabled={name.trim() === ""}
          onPress={() => void block()}
        />
      </View>
    </SettingsSection>
  );
}

function BlockedPersonRow(props: { readonly accountId: string; readonly onUnblock: () => void }) {
  const gt = useGT();
  const name = useColleagueName(props.accountId);
  return (
    <View className="flex-row items-center gap-3 px-4 py-2">
      <Text className="min-w-0 flex-1 text-base text-foreground" numberOfLines={1}>
        {name}
      </Text>
      <Button label={gt`Unblock`} tone="text" onPress={props.onUnblock} />
    </View>
  );
}

function SelectRow(props: {
  readonly label: string;
  readonly value: string;
  readonly actions: MenuAction[];
  readonly disabled?: boolean;
  readonly onSelect: (id: string) => void;
}) {
  return (
    <Menu
      actions={props.disabled ? [] : props.actions}
      onPressAction={({ nativeEvent }) => props.onSelect(nativeEvent.event)}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${props.label}, ${props.value}`}
        accessibilityState={{ disabled: Boolean(props.disabled) }}
        disabled={props.disabled}
        className="active:opacity-70"
      >
        <ListRowLayout
          label={props.label}
          detail={props.value}
          disabled={props.disabled}
          accessory={
            <SymbolView
              name="chevron.down"
              size={14}
              tintColorClassName="accent-chevron"
              type="monochrome"
            />
          }
        />
      </Pressable>
    </Menu>
  );
}
