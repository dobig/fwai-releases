import { useAtomValue } from "@effect/atom-react";
import { isSharedEnvironmentEntry } from "@t3tools/client-runtime/connection";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  EMPTY_VAULT_DRAFT,
  sortVaultEntries,
  toggleVaultScopeProject,
  VAULT_DELIVERY_LABELS,
  VAULT_KIND_LABELS,
  vaultCreateInput,
  vaultDraftFromEntry,
  vaultDraftIssue,
  vaultNamePlaceholder,
  vaultPreviousVersionLabel,
  vaultScopeLabel,
  vaultUpdateInput,
  type VaultDraft,
} from "@t3tools/client-runtime/vault";
import type {
  EnvironmentId,
  ProjectId,
  VaultEntryId,
  VaultEntryKind,
  VaultEntrySummary,
  VaultEntryUsage,
  VaultListResult,
} from "@t3tools/contracts";
import { useFocusEffect, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { useCallback, useEffect, useState } from "react";
import { Pressable, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { relativeTime } from "../../lib/time";
import { useProjects, useThreadShell } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useColleagueName } from "../cloud/fwaiAccount";
import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { SettingsActionRow } from "./components/SettingsActionRow";
import { SettingsChoiceRow } from "./components/SettingsChoiceRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { SettingsSecretsSyncSection } from "./SettingsSecretsSyncSection";

type SecretRoutes = {
  SettingsSecretEdit: { readonly environmentId: EnvironmentId; readonly entryId?: VaultEntryId };
};

const failureMessage = (failure: unknown, fallback = "Try again.") =>
  failure instanceof Error && failure.message ? failure.message : fallback;

const KINDS: ReadonlyArray<VaultEntryKind> = ["password", "token", "note"];
const KIND_SYMBOLS: Record<VaultEntryKind, AppSymbolName> = {
  password: { ios: "key", android: "lock" },
  token: { ios: "curlybraces", android: "terminal" },
  note: "doc.text",
};

function useVaultList(environmentId: EnvironmentId) {
  const list = useAtomCommand(serverEnvironment.listVault, { reportFailure: false });
  const [vault, setVault] = useState<VaultListResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(() => {
    void list({ environmentId, input: undefined }).then((result) => {
      if (result._tag === "Success") {
        setVault(result.value);
        setError(null);
      } else if (!isAtomCommandInterrupted(result)) {
        setError(failureMessage(squashAtomCommandFailure(result), "Could not read the vault."));
      }
    });
  }, [list, environmentId]);
  return { vault, error, reload };
}

/** Settings → Secrets: the vault of one of this person's own environments. Values never show. */
export function SettingsSecretsRouteScreen() {
  const insets = useSafeAreaInsets();
  const { environments } = useEnvironments();
  const own = environments.filter((environment) => !isSharedEnvironmentEntry(environment.entry));
  const [selected, setSelected] = useState<EnvironmentId | null>(null);
  const environmentId =
    own.find((environment) => environment.environmentId === selected)?.environmentId ??
    own[0]?.environmentId ??
    null;
  return (
    <SettingsScreen title="Secrets">
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {own.length > 1 ? (
          <SettingsSection>
            <Menu
              actions={own.map((environment) => ({
                id: environment.environmentId,
                title: environment.label,
                state: environment.environmentId === environmentId ? "on" : undefined,
              }))}
              onPressAction={({ nativeEvent }) => setSelected(nativeEvent.event as EnvironmentId)}
            >
              <Pressable accessibilityRole="button" className="active:opacity-70">
                <ListRowLayout
                  label="Environment"
                  detail={own.find((env) => env.environmentId === environmentId)?.label ?? ""}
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
          </SettingsSection>
        ) : null}
        {environmentId === null ? (
          <Text className="px-2 text-foreground-muted">
            Connect one of your environments to keep secrets in it.
          </Text>
        ) : (
          <EnvironmentSecrets key={environmentId} environmentId={environmentId} />
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function EnvironmentSecrets({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const canCreate = useAtomValue(serverEnvironment.createVaultEntry.permissionAtom(environmentId));
  const canUpdate = useAtomValue(serverEnvironment.updateVaultEntry.permissionAtom(environmentId));
  const projects = useProjects();
  const projectTitle = (projectId: ProjectId) =>
    projects.find((project) => project.environmentId === environmentId && project.id === projectId)
      ?.title;
  const { vault, error, reload } = useVaultList(environmentId);
  // The editor is its own screen; coming back shows what it saved.
  useFocusEffect(reload);
  return (
    <>
      <VaultEntries
        environmentId={environmentId}
        vault={vault}
        error={error}
        canCreate={canCreate}
        canUpdate={canUpdate}
        projectTitle={projectTitle}
      />
      {hasCloudPublicConfig() ? (
        <SettingsSecretsSyncSection environmentId={environmentId} onEntriesChanged={reload} />
      ) : null}
    </>
  );
}

function VaultEntries({
  environmentId,
  vault,
  error,
  canCreate,
  canUpdate,
  projectTitle,
}: {
  readonly environmentId: EnvironmentId;
  readonly vault: VaultListResult | null;
  readonly error: string | null;
  readonly canCreate: boolean;
  readonly canUpdate: boolean;
  readonly projectTitle: (projectId: ProjectId) => string | undefined;
}) {
  const navigation = useNavigation<NativeStackNavigationProp<SecretRoutes>>();
  if (error !== null) {
    return (
      <SettingsSection>
        <ListRowLayout label="Could not read the vault" description={error} />
      </SettingsSection>
    );
  }
  if (vault === null) return null;
  const entries = sortVaultEntries(vault.entries);
  return (
    <SettingsSection
      footer={
        vault.unreadable === 0
          ? undefined
          : vault.unreadable === 1
            ? "1 entry could not be read."
            : `${vault.unreadable} entries could not be read.`
      }
    >
      {entries.map((entry) => {
        const scope =
          entry.scope === "global" ? undefined : vaultScopeLabel(entry.scope, projectTitle);
        return (
          <Pressable
            key={entry.id}
            accessibilityRole="button"
            accessibilityLabel={entry.name}
            disabled={!canUpdate}
            onPress={() =>
              navigation.navigate("SettingsSecretEdit", { environmentId, entryId: entry.id })
            }
            className="active:opacity-70"
          >
            <ListRowLayout
              icon={KIND_SYMBOLS[entry.kind]}
              label={entry.name}
              description={
                [entry.username, entry.domains.join(", ") || undefined, scope]
                  .filter((part) => part !== undefined)
                  .join(" · ") || VAULT_KIND_LABELS[entry.kind]
              }
              detail={
                entry.nameConflict
                  ? "Name used twice"
                  : entry.lastUse
                    ? `${relativeTime(entry.lastUse.at)} ago`
                    : undefined
              }
              accessory={
                <SymbolView
                  name="chevron.right"
                  size={13}
                  tintColorClassName="accent-chevron"
                  type="monochrome"
                />
              }
            />
          </Pressable>
        );
      })}
      <SettingsActionRow
        icon="plus"
        label="Add secret"
        disabled={!canCreate}
        onPress={() => navigation.navigate("SettingsSecretEdit", { environmentId })}
      />
    </SettingsSection>
  );
}

export function SettingsSecretEditRouteScreen({
  route,
}: StaticScreenProps<SecretRoutes["SettingsSecretEdit"]>) {
  const { environmentId, entryId } = route.params;
  const { vault, error, reload } = useVaultList(environmentId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the entry being edited from its environment
  useEffect(() => {
    if (entryId !== undefined) reload();
  }, [reload, entryId]);
  const entry = entryId === undefined ? null : vault?.entries.find((e) => e.id === entryId);
  const title = entryId === undefined ? "Add secret" : (entry?.name ?? "Secret");
  return (
    <SettingsScreen title={title}>
      {entry === undefined ? (
        error === null ? null : (
          <Text className="px-7 pt-4 text-sm text-danger-foreground">{error}</Text>
        )
      ) : (
        <SecretForm key={entry?.id ?? "new"} environmentId={environmentId} entry={entry} />
      )}
    </SettingsScreen>
  );
}

function SecretForm({
  environmentId,
  entry,
}: {
  readonly environmentId: EnvironmentId;
  readonly entry: VaultEntrySummary | null;
}) {
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const options = { reportFailure: false };
  const create = useAtomCommand(serverEnvironment.createVaultEntry, options);
  const update = useAtomCommand(serverEnvironment.updateVaultEntry, options);
  const remove = useAtomCommand(serverEnvironment.deleteVaultEntry, options);
  const restore = useAtomCommand(serverEnvironment.restoreVaultPreviousVersion, options);
  const canRestore = useAtomValue(
    serverEnvironment.restoreVaultPreviousVersion.permissionAtom(environmentId),
  );
  const canDelete = useAtomValue(serverEnvironment.deleteVaultEntry.permissionAtom(environmentId));
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const [draft, setDraft] = useState<VaultDraft>(() =>
    entry === null ? EMPTY_VAULT_DRAFT : vaultDraftFromEntry(entry),
  );
  const [busy, setBusy] = useState<"saving" | "deleting" | "restoring" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const issue = vaultDraftIssue(draft, entry === null ? "create" : "edit");
  const changes = entry === null ? null : vaultUpdateInput(entry, draft);
  const canSave = issue === null && busy === null && (entry === null || changes !== null);
  const shownError = error ?? (issue?.kind === "invalid" ? issue.message : null);
  const valueLabel = draft.kind === "password" ? "Password" : "Value";
  const edit = (patch: Partial<VaultDraft>) => {
    setDraft({ ...draft, ...patch });
    setError(null);
  };

  const finish = (result: AtomCommandResult<unknown, unknown>) => {
    setBusy(null);
    if (result._tag === "Success") {
      if (navigation.isFocused()) navigation.goBack();
    } else if (!isAtomCommandInterrupted(result)) {
      setError(failureMessage(squashAtomCommandFailure(result), "Could not save the secret."));
    }
  };

  const save = async () => {
    if (!canSave) return;
    if (entry !== null && changes === null) return;
    setBusy("saving");
    // iOS offers to save a masked field that leaves the screen with text in it as a login
    // password, so the value is emptied first; a failed save puts it back.
    const masked = draft.kind !== "note";
    if (masked) setDraft({ ...draft, value: "" });
    const result =
      changes === null
        ? await create({ environmentId, input: vaultCreateInput(draft) })
        : await update({ environmentId, input: changes });
    if (masked && result._tag !== "Success") setDraft(draft);
    finish(result);
  };

  const confirmDelete = () => {
    if (entry === null) return;
    Dialog.confirm({
      title: `Delete ${entry.name}?`,
      message: "Agents can no longer use it.",
      confirmText: "Delete",
      destructive: true,
      onConfirm: () => {
        setBusy("deleting");
        void remove({ environmentId, input: { id: entry.id } }).then(finish);
      },
    });
  };

  return (
    <ScreenScrollView
      className="flex-1"
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      contentContainerClassName="gap-6 px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
    >
      <SegmentedControl
        options={KINDS.map((kind) => ({ value: kind, label: VAULT_KIND_LABELS[kind] }))}
        selected={draft.kind}
        onSelect={(kind) => edit({ kind })}
      />
      <SettingsSection>
        <FormField
          label="Name"
          value={draft.name}
          placeholder={vaultNamePlaceholder(draft)}
          onChange={(name) => edit({ name })}
        />
        {draft.kind === "token" ? null : (
          <FormField
            label="Username"
            value={draft.username}
            borderTop
            onChange={(username) => edit({ username })}
          />
        )}
        <FormField
          label={valueLabel}
          value={draft.value}
          placeholder={entry === null ? undefined : "Unchanged"}
          borderTop
          secret={draft.kind !== "note"}
          multiline={draft.kind === "note"}
          onChange={(value) => edit({ value })}
        />
        <FormField
          label="Domains"
          value={draft.domains}
          placeholder="example.com"
          keyboardType="url"
          borderTop
          onChange={(domains) => edit({ domains })}
        />
      </SettingsSection>
      <SettingsSection title="Available in">
        <SettingsChoiceRow
          label="All projects"
          selected={draft.scope === "global"}
          onPress={() => edit({ scope: "global" })}
        />
        <SettingsChoiceRow
          label="Chosen projects"
          separated
          selected={draft.scope !== "global"}
          disabled={projects.length === 0}
          onPress={() => {
            if (draft.scope === "global") edit({ scope: { projects: [] } });
          }}
        />
        {draft.scope === "global"
          ? null
          : projects.map((project) => (
              <SettingsSwitchRow
                key={project.id}
                label={project.title}
                value={draft.scope !== "global" && draft.scope.projects.includes(project.id)}
                onValueChange={() =>
                  edit({ scope: toggleVaultScopeProject(draft.scope, project.id) })
                }
              />
            ))}
      </SettingsSection>
      {entry?.previous ? (
        <SettingsSection title="Previous version">
          <ListRowLayout
            label={vaultPreviousVersionLabel(
              entry.previous,
              `${relativeTime(entry.previous.replacedAt)} ago`,
            )}
          />
          {canRestore ? (
            <SettingsActionRow
              icon="arrow.uturn.backward"
              label="Use this version"
              loading={busy === "restoring"}
              disabled={busy !== null}
              onPress={() => {
                setBusy("restoring");
                void restore({ environmentId, input: { id: entry.id } }).then(finish);
              }}
            />
          ) : null}
        </SettingsSection>
      ) : null}
      {entry?.lastUse ? (
        <LastUseSection environmentId={environmentId} usage={entry.lastUse} />
      ) : null}
      {shownError ? (
        <Text className="px-2 text-sm text-danger-foreground">{shownError}</Text>
      ) : null}
      <Button
        tone="primary"
        fullWidth
        loading={busy === "saving"}
        disabled={!canSave}
        onPress={() => void save()}
        label={entry === null ? "Add secret" : "Save changes"}
      />
      {entry !== null && canDelete ? (
        <SettingsSection>
          <SettingsActionRow
            icon="trash"
            label="Delete secret"
            tone="danger"
            loading={busy === "deleting"}
            disabled={busy !== null}
            onPress={confirmDelete}
          />
        </SettingsSection>
      ) : null}
    </ScreenScrollView>
  );
}

function FormField(props: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly placeholder?: string | undefined;
  readonly keyboardType?: "url";
  readonly secret?: boolean;
  readonly multiline?: boolean;
  readonly borderTop?: boolean;
}) {
  return (
    <View
      className={
        props.borderTop ? "gap-1.5 border-t border-border-subtle px-4 py-3" : "gap-1.5 px-4 py-3"
      }
    >
      <Text className="text-sm text-foreground-muted">{props.label}</Text>
      <TextInput
        accessibilityLabel={props.label}
        value={props.value}
        placeholder={props.placeholder}
        placeholderTextColorClassName="accent-foreground-muted"
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType={props.keyboardType}
        secureTextEntry={props.secret}
        multiline={props.multiline}
        // A masked field takes no content type: any type makes iOS 27 resize the keyboard on every
        // tap after a copy. The rest keep iOS from offering to save a value to its own passwords.
        textContentType={props.secret ? undefined : props.multiline ? "oneTimeCode" : "none"}
        textAlignVertical={props.multiline ? "top" : "center"}
        onChangeText={props.onChange}
        className={
          props.multiline
            ? "min-h-24 font-sans text-base text-foreground"
            : "min-h-8 font-sans text-base text-foreground"
        }
      />
    </View>
  );
}

function LastUseSection({
  environmentId,
  usage,
}: {
  readonly environmentId: EnvironmentId;
  readonly usage: VaultEntryUsage;
}) {
  const selectDetail = useSelectWorkspaceDetail();
  const thread = useThreadShell(scopeThreadRef(environmentId, usage.threadId));
  return (
    <SettingsSection title="Last used">
      <ListRowLayout
        label={`${relativeTime(usage.at)} ago`}
        detail={VAULT_DELIVERY_LABELS[usage.delivery]}
      />
      {usage.accountId ? <UsedByRow accountId={usage.accountId} /> : null}
      {thread ? (
        <SettingsActionRow
          icon="text.bubble"
          label={thread.title}
          onPress={() =>
            selectDetail({
              name: "Thread",
              params: { environmentId: String(environmentId), threadId: String(usage.threadId) },
            })
          }
        />
      ) : (
        <ListRowLayout label="A thread no longer here" />
      )}
    </SettingsSection>
  );
}

function UsedByRow({ accountId }: { readonly accountId: string }) {
  return <ListRowLayout label="By" detail={useColleagueName(accountId)} />;
}
