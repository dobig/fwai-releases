// fwai: add a provider instance to an environment, or edit or remove one, with the result web's
// Add provider wizard and provider cards give (fwai_code#320).
import { useAtomValue } from "@effect/atom-react";
import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  ACP_REGISTRY_DRIVER,
  acpRegistryAgentConfig,
  addableProviderDrivers,
  canRemoveProviderInstance,
  FIRST_CLASS_ACP_REGISTRY_AGENT_IDS,
  isConfiguredAcpRegistryAgent,
  hasStoredSecret,
  isManagedProviderInstance,
  managedProviderConfigKeys,
  nextProviderInstanceConfig,
  nextSecretFieldConfig,
  planProviderInstanceCreate,
  planProviderInstanceUpdate,
  providerInstanceEnabled,
  providerInstanceFields,
  providerInstanceIdError,
  readProviderConfigBoolean,
  readProviderConfigString,
  readProviderSelectValue,
  removedAcpRegistryAgentId,
  reservedProviderInstanceIds,
  suggestProviderInstanceId,
  type ProviderClientDefinition,
  type ProviderInstanceFieldModel,
} from "@t3tools/client-runtime/fwai-provider-instance-form";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  ACP_REGISTRY_MAX_AGENTS,
  ACP_REGISTRY_SEARCH_QUERY_MAX_LENGTH,
  AuthProvidersManageScope,
  isManagedDriverAllowed,
  ProviderDriverKind,
  ProviderInstanceId,
  type AcpRegistrySearchAgent,
  type EnvironmentId,
  type ProviderInstanceConfig,
  type ProviderInstanceMutation,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { View, type TextInputInstance } from "react-native";

import { ProviderIcon } from "../../components/ProviderIcon";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ControlPill } from "../../components/ui/ControlPill";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { SearchField } from "../../components/ui/SearchField";
import { useEnvironments } from "../../state/environments";
import { environmentPresentations } from "../../state/presentation";
import { useDebouncedValue } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useIsSharedEnvironment } from "../../state/sharing";
import { useAtomCommand } from "../../state/use-atom-command";
import { ChatSheet } from "../chat/ChatSheet";

type Params = { readonly environmentId: string; readonly instanceId?: string };

const INPUT_CLASS = "min-h-11 border-0 bg-transparent py-2.5 text-base text-foreground";
const EMPTY_INSTANCES: Readonly<Record<string, ProviderInstanceConfig>> = {};
const EMPTY_CONFIG: Readonly<Record<string, unknown>> = {};
const ACP_REGISTRY_SEARCH_DEBOUNCE_MS = 300;

/** Whether an environment's policy leaves anything to add: a built-in driver or the ACP Registry. */
export function canAddProviderInstance(policy: Parameters<typeof addableProviderDrivers>[0]) {
  return (
    addableProviderDrivers(policy).length > 0 || isManagedDriverAllowed(policy, ACP_REGISTRY_DRIVER)
  );
}

/** Whether this session may add, edit and remove the environment's provider instances. */
export function useCanManageProviderInstances(environmentId: EnvironmentId): boolean {
  const scoped = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const permitted = useAtomValue(
    serverEnvironment.mutateProviderInstance.permissionAtom(environmentId),
  );
  // A shared environment belongs to its owner; collaborators never change its providers.
  const shared = useIsSharedEnvironment(environmentId);
  return scoped && permitted && !shared;
}

function useConnectedEnvironment(environmentId: EnvironmentId) {
  const { environments } = useEnvironments();
  const environment = environments.find((entry) => entry.environmentId === environmentId);
  return environment?.connection.phase === "connected" && environment.serverConfig
    ? { ...environment, serverConfig: environment.serverConfig }
    : null;
}

function useRunMutation(environmentId: EnvironmentId) {
  const m = useMessages();
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance, {
    reportFailure: false,
    reportDefect: false,
  });
  const pendingRef = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run(
    providerInstanceMutation: ProviderInstanceMutation,
    failureTitle: string,
  ): Promise<boolean> {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const result = await mutate({ environmentId, input: { patch: {}, providerInstanceMutation } });
    pendingRef.current = false;
    setPending(false);
    return reportResult(result, failureTitle);
  }
  function reportResult(result: AtomCommandResult<unknown, unknown>, failureTitle: string) {
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : failureTitle,
      );
    }
    return false;
  }
  return { run, pending, error, setError };
}

/** `ProviderInstance`: with `instanceId` edits that instance, otherwise adds one. */
export function ProviderInstanceSheet(props: StaticScreenProps<Params>) {
  const gt = useGT();
  const navigation = useNavigation();
  const environmentId = props.route.params.environmentId as EnvironmentId;
  const environment = useConnectedEnvironment(environmentId);
  const canManage = useCanManageProviderInstances(environmentId);
  const instanceId = props.route.params.instanceId;
  const title = instanceId === undefined ? gt`Add provider` : gt`Edit`;
  if (environment === null || !canManage) {
    return (
      <ChatSheet title={title} onClose={() => navigation.goBack()}>
        <Text textRole="footnote" className="pt-6 text-center text-foreground-muted">
          {environment === null ? gt`Select a connected environment.` : gt`Limited permissions`}
        </Text>
      </ChatSheet>
    );
  }
  // Each form keeps its draft from mount, so another environment or instance mounts a new one.
  return instanceId === undefined ? (
    <AddProviderInstance key={environmentId} environment={environment} />
  ) : (
    <EditProviderInstance
      key={`${environmentId}:${instanceId}`}
      environment={environment}
      instanceId={ProviderInstanceId.make(instanceId)}
    />
  );
}

type ConnectedEnvironment = NonNullable<ReturnType<typeof useConnectedEnvironment>>;

interface Choice {
  readonly definition: ProviderClientDefinition;
  readonly agent: AcpRegistrySearchAgent | null;
}

function AddProviderInstance({ environment }: { readonly environment: ConnectedEnvironment }) {
  const gt = useGT();
  const resolve = useMessages();
  const navigation = useNavigation();
  const { environmentId, serverConfig } = environment;
  const instances = serverConfig.settings.providerInstances ?? EMPTY_INSTANCES;
  const policy = serverConfig.managedPolicy;
  const [choice, setChoice] = useState<Choice | null>(null);
  const [label, setLabel] = useState("");
  const [idOverride, setIdOverride] = useState<string | null>(null);
  const [config, setConfig] = useState<Record<string, unknown>>({});
  const [attempted, setAttempted] = useState(false);
  const [rejected, setRejected] = useState<RejectedDrafts>({});
  const { run, pending, error } = useRunMutation(environmentId);

  const existing = reservedProviderInstanceIds(instances);
  const instanceId =
    choice === null
      ? ""
      : (idOverride ?? suggestProviderInstanceId(choice.definition, label, existing));
  const idError = providerInstanceIdError(instanceId, existing, resolve);

  const choose = (next: Choice, nextLabel: string, nextConfig: Record<string, unknown>) => {
    setChoice(next);
    setLabel(nextLabel);
    setIdOverride(null);
    setConfig(nextConfig);
    setRejected({});
    setAttempted(false);
  };

  const fields =
    choice === null || choice.agent !== null
      ? []
      : providerInstanceFields(choice.definition, config, resolve);
  const invalid = hasRejectedField(fields, rejected);

  const save = async () => {
    if (choice === null) return;
    setAttempted(true);
    if (idError !== null || invalid) return;
    const saved = await run(
      planProviderInstanceCreate({
        driver: choice.definition.driverKind,
        instanceId: ProviderInstanceId.make(instanceId),
        draft: { label, config },
      }),
      gt`Could not add provider instance`,
    );
    if (saved) navigation.goBack();
  };

  if (choice === null) {
    const drivers = addableProviderDrivers(policy);
    return (
      <ChatSheet title={gt`Add provider`} onClose={() => navigation.goBack()}>
        {drivers.length === 0 ? null : (
          <ListSection>
            {drivers.map((definition, index) => (
              <View
                key={definition.driverKind}
                className={index > 0 ? "border-t border-border-subtle" : undefined}
              >
                <ListActionRow
                  leading={<ProviderIcon provider={definition.driverKind} size={20} />}
                  label={definition.label}
                  onPress={() => choose({ definition, agent: null }, definition.label, {})}
                />
              </View>
            ))}
          </ListSection>
        )}
        {isManagedDriverAllowed(policy, ACP_REGISTRY_DRIVER) ? (
          <AcpRegistrySearch
            environmentId={environmentId}
            instances={instances}
            onPrepared={(agent, agentConfig) => {
              const definition = providerClients.get(ACP_REGISTRY_DRIVER);
              if (definition) choose({ definition, agent }, agent.name, agentConfig);
            }}
          />
        ) : null}
      </ChatSheet>
    );
  }

  const definition = choice.definition;
  return (
    <ChatSheet
      title={choice.agent?.name ?? definition.label}
      onCancel={() => setChoice(null)}
      dismissDisabled={pending}
      confirm={{
        label: gt`Add instance`,
        onPress: () => void save(),
        disabled: pending || invalid,
        loading: pending,
      }}
    >
      <IdentityFields
        label={label}
        placeholder={definition.label}
        onLabelChange={setLabel}
        instanceId={instanceId}
        onInstanceIdChange={setIdOverride}
        instanceIdError={attempted ? idError : null}
        editable={!pending}
      />
      <ConfigFields
        fields={fields}
        config={config}
        saved={EMPTY_CONFIG}
        locked={managedProviderConfigKeys(policy, definition.driverKind)}
        editable={!pending}
        rejected={rejected}
        onRejectedChange={setRejected}
        onChange={setConfig}
      />
      <ErrorText error={error} />
    </ChatSheet>
  );
}

function EditProviderInstance({
  environment,
  instanceId,
}: {
  readonly environment: ConnectedEnvironment;
  readonly instanceId: ProviderInstanceId;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const navigation = useNavigation();
  const { environmentId, serverConfig } = environment;
  const policy = serverConfig.managedPolicy;
  const providers = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  const provider = providers.get(environmentId)?.find((entry) => entry.instanceId === instanceId);
  const configured = serverConfig.settings.providerInstances?.[instanceId];
  const driver = configured?.driver ?? provider?.driver;
  const definition = driver ? providerClients.get(ProviderDriverKind.make(driver)) : undefined;
  const current: ProviderInstanceConfig | undefined =
    configured ?? (driver ? { driver: ProviderDriverKind.make(driver) } : undefined);
  const [label, setLabel] = useState(current?.displayName ?? "");
  const saved: Readonly<Record<string, unknown>> =
    current?.config !== null && typeof current?.config === "object"
      ? (current.config as Record<string, unknown>)
      : EMPTY_CONFIG;
  const [config, setConfig] = useState<Record<string, unknown>>(() => ({ ...saved }));
  const [rejected, setRejected] = useState<RejectedDrafts>({});
  // fx, Kiro and Antigravity start off until configured, as the list shows them.
  const [enabled, setEnabled] = useState(() =>
    driver ? providerInstanceEnabled(configured, ProviderDriverKind.make(driver)) : false,
  );
  const { run, pending, error, setError } = useRunMutation(environmentId);
  const uninstall = useAtomCommand(serverEnvironment.uninstallAcpRegistryManagedBinary, {
    reportFailure: false,
    reportDefect: false,
  });
  const name = provider?.displayName ?? current?.displayName ?? definition?.label ?? instanceId;
  // An instance the administrator's policy owns is shown but not changed.
  const editable = !pending && !isManagedProviderInstance(policy, instanceId);

  if (current === undefined || definition === undefined) {
    return (
      <ChatSheet title={gt`Edit`} onClose={() => navigation.goBack()}>
        <Text textRole="footnote" className="pt-6 text-center text-foreground-muted">
          {gt`This provider is not available on this environment.`}
        </Text>
      </ChatSheet>
    );
  }

  const fields = providerInstanceFields(definition, config, resolve);
  const invalid = hasRejectedField(fields, rejected);

  const save = async () => {
    if (invalid) return;
    const updated = await run(
      planProviderInstanceUpdate({ instanceId, current, draft: { label, config }, enabled }),
      gt`Could not update provider instance`,
    );
    if (updated) navigation.goBack();
  };

  const remove = () => {
    Dialog.alert(gt`Remove the ${{ provider: name }} provider instance?`, undefined, [
      { text: gt`Cancel`, style: "cancel" },
      {
        text: gt`Remove`,
        style: "destructive",
        onPress: () => {
          void (async () => {
            const removed = await run(
              { operation: "remove", instanceId },
              gt`Could not delete provider instance`,
            );
            if (!removed) return;
            const agentId = removedAcpRegistryAgentId(current);
            // The host keeps the agent's files while another instance still uses them.
            if (agentId !== null) {
              const result = await uninstall({ environmentId, input: { agentId } });
              if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
                setError(gt`Provider deleted, but managed files remain`);
                return;
              }
            }
            navigation.goBack();
          })();
        },
      },
    ]);
  };

  return (
    <ChatSheet
      title={name}
      onCancel={() => navigation.goBack()}
      dismissDisabled={pending}
      confirm={{
        label: gt`Save`,
        onPress: () => void save(),
        disabled: !editable || invalid,
        loading: pending,
      }}
    >
      <IdentityFields
        label={label}
        placeholder={definition.label}
        onLabelChange={setLabel}
        instanceId={instanceId}
        instanceIdError={null}
        editable={editable}
      />
      <ListSection>
        <ListToggleRow
          label={gt`Enabled`}
          disabled={!editable}
          value={enabled}
          onValueChange={setEnabled}
        />
      </ListSection>
      <ConfigFields
        fields={fields}
        config={config}
        saved={saved}
        locked={managedProviderConfigKeys(policy, definition.driverKind)}
        editable={editable}
        rejected={rejected}
        onRejectedChange={setRejected}
        onChange={setConfig}
      />
      {canRemoveProviderInstance(policy, definition, instanceId) ? (
        <ListSection>
          <ListActionRow tone="danger" label={gt`Remove`} disabled={pending} onPress={remove} />
        </ListSection>
      ) : null}
      <ErrorText error={error} />
    </ChatSheet>
  );
}

function IdentityFields(props: {
  readonly label: string;
  readonly placeholder: string;
  readonly onLabelChange: (value: string) => void;
  readonly instanceId: string;
  readonly onInstanceIdChange?: (value: string) => void;
  readonly instanceIdError: string | null;
  readonly editable: boolean;
}) {
  const gt = useGT();
  const labelTitle = gt({ context: "noun, display name" })`Label`;
  const idTitle = gt`Instance ID`;
  return (
    <>
      <ListSection title={labelTitle}>
        <View className="bg-grouped-card px-4 py-1">
          <TextInput
            accessibilityLabel={labelTitle}
            placeholder={props.placeholder}
            placeholderTextColorClassName="accent-foreground-muted"
            maxLength={64}
            autoCorrect={false}
            editable={props.editable}
            value={props.label}
            onChangeText={props.onLabelChange}
            className={INPUT_CLASS}
          />
        </View>
      </ListSection>
      <ListSection
        title={idTitle}
        {...(props.instanceIdError ? {} : { footer: gt`Letters, digits, '-', or '_'.` })}
      >
        <View className="bg-grouped-card px-4 py-1">
          <TextInput
            accessibilityLabel={idTitle}
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={64}
            editable={props.editable && props.onInstanceIdChange !== undefined}
            value={props.instanceId}
            onChangeText={(value) => props.onInstanceIdChange?.(value)}
            className={
              props.onInstanceIdChange === undefined
                ? `${INPUT_CLASS} text-foreground-muted`
                : INPUT_CLASS
            }
          />
        </View>
      </ListSection>
      {props.instanceIdError ? (
        <Text accessibilityRole="alert" textRole="footnote" className="px-2 text-danger-foreground">
          {props.instanceIdError}
        </Text>
      ) : null}
    </>
  );
}

/** Text a field's schema rejected, by field key; it stays on screen and blocks saving. */
type RejectedDrafts = Readonly<Record<string, string>>;

function hasRejectedField(
  fields: ReadonlyArray<ProviderInstanceFieldModel>,
  rejected: RejectedDrafts,
): boolean {
  return fields.some((field) => rejected[field.key] !== undefined);
}

function ConfigFields(props: {
  readonly fields: ReadonlyArray<ProviderInstanceFieldModel>;
  readonly config: Record<string, unknown>;
  /** The config as the host has it, so a secret field can put back or clear what was saved. */
  readonly saved: Readonly<Record<string, unknown>>;
  readonly locked: ReadonlySet<string>;
  readonly editable: boolean;
  readonly rejected: RejectedDrafts;
  readonly onRejectedChange: (rejected: RejectedDrafts) => void;
  readonly onChange: (config: Record<string, unknown>) => void;
}) {
  return props.fields.map((field) => {
    const editable = props.editable && !props.locked.has(field.key);
    if (field.control === "switch" || (field.control === "select" && field.options)) {
      return (
        <ChoiceField
          key={field.key}
          field={field}
          config={props.config}
          editable={editable}
          onChange={props.onChange}
        />
      );
    }
    if (field.secret === true || field.control === "password") {
      return (
        <SecretField
          key={field.key}
          field={field}
          config={props.config}
          saved={props.saved[field.key]}
          editable={editable}
          onChange={props.onChange}
        />
      );
    }
    const rejected = props.rejected[field.key];
    return (
      <TextField
        key={field.key}
        field={field}
        value={rejected ?? readProviderConfigString(props.config, field.key)}
        rejected={rejected !== undefined}
        editable={editable}
        onChangeText={(next) => {
          const { [field.key]: _previous, ...others } = props.rejected;
          const clears = field.clearWhenEmpty === "omit" && next.trim().length === 0;
          props.onRejectedChange(
            clears || field.accepts(next) ? others : { ...others, [field.key]: next },
          );
          props.onChange(nextProviderInstanceConfig(props.config, field, next));
        }}
      />
    );
  });
}

function ChoiceField(props: {
  readonly field: ProviderInstanceFieldModel;
  readonly config: Record<string, unknown>;
  readonly editable: boolean;
  readonly onChange: (config: Record<string, unknown>) => void;
}) {
  const { field, config } = props;
  const set = (value: string | boolean) =>
    props.onChange(nextProviderInstanceConfig(config, field, value));
  const footer = field.description ? { footer: field.description } : {};
  if (field.control === "switch" || !field.options) {
    return (
      <ListSection {...footer}>
        <ListToggleRow
          label={field.label}
          disabled={!props.editable}
          value={readProviderConfigBoolean(config, field.key, field.defaultBooleanValue)}
          onValueChange={set}
        />
      </ListSection>
    );
  }
  const selected = readProviderSelectValue(config, field.key, field.options);
  const fallback = field.options[0]?.value ?? "";
  return (
    <ListSection title={field.label} {...footer}>
      {field.options.map((option, index) => (
        <ListChoiceRow
          key={option.value}
          label={option.label}
          selected={option.value === selected}
          separated={index > 0}
          disabled={!props.editable}
          onPress={() => set(option.value === fallback ? "" : option.value)}
        />
      ))}
    </ListSection>
  );
}

function TextField(props: {
  readonly field: ProviderInstanceFieldModel;
  readonly value: string;
  readonly rejected: boolean;
  readonly editable: boolean;
  readonly onChangeText: (value: string) => void;
}) {
  const gt = useGT();
  const { field } = props;
  return (
    <View className="gap-2">
      <ListSection
        title={field.label}
        {...(field.description ? { footer: field.description } : {})}
      >
        <View className="bg-grouped-card px-4 py-1">
          <TextInput
            accessibilityLabel={field.label}
            placeholder={field.placeholder ?? ""}
            placeholderTextColorClassName="accent-foreground-muted"
            autoCapitalize="none"
            autoCorrect={false}
            multiline={field.control === "textarea"}
            editable={props.editable}
            value={props.value}
            onChangeText={props.onChangeText}
            className={INPUT_CLASS}
          />
        </View>
      </ListSection>
      {props.rejected ? (
        <Text accessibilityRole="alert" textRole="footnote" className="px-2 text-danger-foreground">
          {gt`Enter a valid value. It was not saved.`}
        </Text>
      ) : null}
    </View>
  );
}

/**
 * A saved secret comes back redacted or as a reference and never shows. Typing replaces it,
 * emptying the field puts it back, and Clear removes it on save.
 */
function SecretField(props: {
  readonly field: ProviderInstanceFieldModel;
  readonly config: Record<string, unknown>;
  readonly saved: unknown;
  readonly editable: boolean;
  readonly onChange: (config: Record<string, unknown>) => void;
}) {
  const gt = useGT();
  const { field } = props;
  const [draft, setDraft] = useState("");
  const [cleared, setCleared] = useState(false);
  const saved = cleared ? undefined : props.saved;
  const stored = hasStoredSecret(saved);
  const update = (next: string, nextSaved: unknown) =>
    props.onChange(
      nextSecretFieldConfig({ config: props.config, field, saved: nextSaved, draft: next }),
    );
  return (
    <ListSection title={field.label} {...(field.description ? { footer: field.description } : {})}>
      <View className="flex-row items-center gap-2 bg-grouped-card px-4 py-1">
        <TextInput
          accessibilityLabel={field.label}
          placeholder={
            stored ? gt`Stored secret, enter a new value to replace` : (field.placeholder ?? "")
          }
          placeholderTextColorClassName="accent-foreground-muted"
          autoCapitalize="none"
          autoCorrect={false}
          secureTextEntry
          editable={props.editable}
          value={draft}
          onChangeText={(next) => {
            setDraft(next);
            update(next, saved);
          }}
          className={`${INPUT_CLASS} min-w-0 flex-1`}
        />
        {stored && props.editable ? (
          <ControlPill
            icon="xmark"
            accessibilityLabel={gt`Clear ${{ field: field.label }}`}
            onPress={() => {
              setCleared(true);
              setDraft("");
              update("", undefined);
            }}
          />
        ) : null}
      </View>
    </ListSection>
  );
}

function AcpRegistrySearch(props: {
  readonly environmentId: EnvironmentId;
  readonly instances: Readonly<Record<string, ProviderInstanceConfig>>;
  readonly onPrepared: (agent: AcpRegistrySearchAgent, config: Record<string, unknown>) => void;
}) {
  const gt = useGT();
  const inputRef = useRef<TextInputInstance | null>(null);
  const [text, setText] = useState("");
  const query = useDebouncedValue(text.trim(), ACP_REGISTRY_SEARCH_DEBOUNCE_MS);
  const [preparingId, setPreparingId] = useState<string | null>(null);
  const [prepareError, setPrepareError] = useState<string | null>(null);
  const search = useEnvironmentQuery(
    serverEnvironment.searchAcpRegistry({
      environmentId: props.environmentId,
      input: query ? { query } : { query: "", limit: ACP_REGISTRY_MAX_AGENTS },
    }),
  );
  const prepareAgent = useAtomCommand(serverEnvironment.prepareAcpRegistryAgent, {
    reportFailure: false,
    reportDefect: false,
  });
  const results =
    search.data?.agents.filter((agent) => !FIRST_CLASS_ACP_REGISTRY_AGENT_IDS.has(agent.id)) ??
    null;

  const prepare = async (agent: AcpRegistrySearchAgent) => {
    if (preparingId !== null) return;
    setPrepareError(null);
    setPreparingId(agent.id);
    const result = await prepareAgent({
      environmentId: props.environmentId,
      input: { agentId: agent.id },
    });
    setPreparingId(null);
    if (result._tag === "Success") {
      props.onPrepared(agent, acpRegistryAgentConfig(agent, result.value));
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setPrepareError(
      failure instanceof Error && failure.message.trim()
        ? failure.message
        : gt`The ACP could not be prepared.`,
    );
  };

  return (
    <View className="gap-2">
      <Text textRole="footnote" className="px-2 font-t3-medium text-foreground-muted">
        {gt`Or choose from ACP Registry`}
      </Text>
      <SearchField
        autoFocus={false}
        inputRef={inputRef}
        accessibilityLabel={gt`Search ACP Registry`}
        clearAccessibilityLabel={gt`Clear search`}
        placeholder={gt`Search agents…`}
        value={text}
        onChangeText={(value) => setText(value.slice(0, ACP_REGISTRY_SEARCH_QUERY_MAX_LENGTH))}
        onClear={() => setText("")}
      />
      {search.error || prepareError ? (
        <Text accessibilityRole="alert" textRole="footnote" className="px-2 text-danger-foreground">
          {prepareError ?? search.error}
        </Text>
      ) : null}
      {results === null ? (
        search.isPending ? (
          <Text textRole="footnote" className="px-2 text-center text-foreground-muted">
            {gt`Searching the registry...`}
          </Text>
        ) : null
      ) : results.length === 0 ? (
        <Text textRole="footnote" className="px-2 text-center text-foreground-muted">
          {gt`No compatible agents found`}
        </Text>
      ) : (
        <ListSection>
          {results.map((agent, index) => {
            const added = isConfiguredAcpRegistryAgent(props.instances, agent.id);
            const preparing = preparingId === agent.id;
            return (
              <View
                key={agent.id}
                className={index > 0 ? "border-t border-border-subtle" : undefined}
              >
                <ListActionRow
                  leading={
                    <ProviderIcon provider={ACP_REGISTRY_DRIVER} iconUrl={agent.icon} size={20} />
                  }
                  label={agent.name}
                  {...(agent.description ? { description: agent.description } : {})}
                  {...(added
                    ? { detail: gt`Added` }
                    : preparing
                      ? {
                          detail: agent.distribution === "binary" ? gt`Downloading` : gt`Preparing`,
                        }
                      : {})}
                  loading={preparing}
                  disabled={added || (preparingId !== null && !preparing)}
                  onPress={() => void prepare(agent)}
                />
              </View>
            );
          })}
        </ListSection>
      )}
    </View>
  );
}

function ErrorText({ error }: { readonly error: string | null }) {
  return error ? (
    <Text accessibilityRole="alert" textRole="footnote" className="px-2 text-danger-foreground">
      {error}
    </Text>
  ) : null;
}
