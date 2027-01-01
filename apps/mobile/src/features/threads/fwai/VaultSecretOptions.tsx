// The vault in a secret request card: vault approval and "Used <name>" rows, the owner-only
// pending row in a shared environment, the site the value may be typed into pages on, matching
// entries and Save to vault.
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  secretRequestDisplay,
  secretRequestFailureMessage,
  type SecretRequestItem,
  type SecretRequestReply,
  type SecretRequestSource,
} from "@t3tools/client-runtime/secret-request";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  SECRET_REQUEST_ANY_SITE,
  SECRET_REQUEST_SITE_LABEL,
  secretRequestShowsSite,
  secretRequestSiteDraft,
  secretRequestSiteIssue,
  secretRequestVaultOptions,
  VAULT_KIND_LABELS,
  vaultApprovalPrompt,
  vaultApprovalSite,
  vaultDraftForRequest,
  vaultEntryDetails,
  vaultNamePlaceholder,
  vaultRequestDisplay,
  vaultSaveFromRequestIssue,
  vaultScopeLabel,
  type VaultDraft,
  type VaultRequestDisplay,
} from "@t3tools/client-runtime/vault";
import type {
  EnvironmentId,
  OrchestrationV2ProjectedTurnItem,
  ProjectId,
  VaultEntryKind,
  VaultMatchesForRequestResult,
  VaultRequestMatch,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useGT, useMessages } from "gt-react-native";
import { useContext, useEffect, useEffectEvent, useState, type ReactNode } from "react";
import { View, type ColorValue } from "react-native";

import { AskAnswerContext } from "../../../fwai/botJobs/taskAsksState";
import { SymbolView, type AppSymbolName } from "../../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { SegmentedControl } from "../../../components/ui/SegmentedControl";
import { ThemedSwitch } from "../../../components/ui/ThemedSwitch";
import { useProjects, useThreadShell } from "../../../state/entities";
import { serverEnvironment } from "../../../state/server";
import { useIsSharedEnvironment } from "../../../state/sharing";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useColleagueName } from "../../cloud/fwaiAccount";
import { FwaiDecisionCard, FwaiDecisionTitle } from "../../../fwai/decisionCard/FwaiDecisionCard";

const KINDS: ReadonlyArray<VaultEntryKind> = ["password", "token", "note"];
const LOCK_SYMBOL: AppSymbolName = { ios: "lock", android: "lock" };
const KEY_SYMBOL: AppSymbolName = { ios: "key", android: "lock" };

function StatusRow(props: {
  readonly icon: AppSymbolName;
  readonly iconColor: ColorValue;
  readonly label: string;
}) {
  return (
    <View className="mb-3 min-h-9 flex-row items-center gap-2 px-1">
      <SymbolView name={props.icon} size={13} tintColor={props.iconColor} type="monochrome" />
      <Text className="flex-1 font-sans text-sm text-foreground-muted" numberOfLines={2}>
        {props.label}
      </Text>
    </View>
  );
}

/**
 * The row a secret request card shows instead of its own, or null: a request naming a vault
 * entry is never answered with a value, and in a shared environment only the owner answers,
 * because secrets are saved on the owner's machine.
 */
export function useVaultSecretRequestRow(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly iconColor: ColorValue;
}): ReactNode {
  const m = useMessages();
  const gt = useGT();
  const sharedEnvironment = useIsSharedEnvironment(props.environmentId);
  const { item, visibility } = props.projectedItem;
  if (item.type !== "secret_request") return null;
  const vaultDisplay = vaultRequestDisplay(item, visibility);
  if (vaultDisplay !== null) {
    return vaultDisplay.kind === "approval-pending" ? (
      <VaultApprovalRequest
        environmentId={props.environmentId}
        item={item}
        display={vaultDisplay}
        sharedEnvironment={sharedEnvironment}
        iconColor={props.iconColor}
      />
    ) : (
      <StatusRow
        icon={
          vaultDisplay.kind === "pending-elsewhere"
            ? LOCK_SYMBOL
            : vaultDisplay.outcome === "used"
              ? KEY_SYMBOL
              : "minus"
        }
        iconColor={props.iconColor}
        label={vaultDisplay.label}
      />
    );
  }
  if (sharedEnvironment && secretRequestDisplay(item, visibility, m).kind === "pending") {
    return (
      <StatusRow
        icon={LOCK_SYMBOL}
        iconColor={props.iconColor}
        label={`${item.label} · ${gt`Waiting for the owner`}`}
      />
    );
  }
  return null;
}

function VaultApprovalRequest(props: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretRequestItem;
  readonly display: Extract<VaultRequestDisplay, { kind: "approval-pending" }>;
  readonly sharedEnvironment: boolean;
  readonly iconColor: ColorValue;
}) {
  const gt = useGT();
  const { item, display } = props;
  const permitted = useAtomValue(
    serverEnvironment.answerVaultApproval.permissionAtom(props.environmentId),
  );
  const answer = useAtomCommand(serverEnvironment.answerVaultApproval, {
    label: "answer vault approval",
  });
  const requesterName = useColleagueName(display.requestedByAccountId ?? "");
  const threadTitle = useThreadShell(scopeThreadRef(props.environmentId, item.threadId))?.title;
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [siteText, setSiteText] = useState(() => secretRequestSiteDraft(item));
  const site = vaultApprovalSite(siteText);
  const onAnswer = useContext(AskAnswerContext);
  const ownRun = display.requestedByAccountId === undefined;
  if (props.sharedEnvironment || !permitted) {
    return (
      <StatusRow
        icon={LOCK_SYMBOL}
        iconColor={props.iconColor}
        label={gt`Waiting for the owner to allow ${{ name: display.entryName }}`}
      />
    );
  }
  const decide = async (decision: "allow" | "deny") => {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    const result = await answer({
      environmentId: props.environmentId,
      input: {
        threadId: item.threadId,
        turnItemId: item.id,
        decision,
        ...(display.confirmSite && site !== undefined ? { site } : {}),
      },
    }).finally(() => setSubmitting(false));
    if (!isAtomCommandInterrupted(result)) onAnswer?.(result._tag === "Success");
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      setError(secretRequestFailureMessage(squashAtomCommandFailure(result)));
    }
  };
  return (
    <FwaiDecisionCard className="mb-3">
      <FwaiDecisionTitle kind="permission">
        {vaultApprovalPrompt({
          requesterName: ownRun ? undefined : requesterName,
          entryName: display.entryName,
          threadTitle,
        })}
      </FwaiDecisionTitle>
      {display.confirmSite ? (
        <SecretSiteField
          value={siteText}
          editable={!submitting}
          onChange={(text) => {
            setSiteText(text);
            setError(null);
          }}
        />
      ) : null}
      {error !== null ? (
        <Text
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="font-sans text-sm text-danger-foreground"
        >
          {error}
        </Text>
      ) : null}
      <View className="flex-row flex-wrap gap-2.5">
        <Button
          label={
            ownRun
              ? gt({ context: "verb, lets the agent use the vault entry" })`Allow`
              : gt`Approve once`
          }
          tone="primary"
          disabled={submitting || (display.confirmSite && site === undefined)}
          onPress={() => void decide("allow")}
        />
        <Button
          label={gt({ context: "verb, rejects the approval request" })`Decline`}
          tone="danger"
          disabled={submitting}
          onPress={() => void decide("deny")}
        />
      </View>
    </FwaiDecisionCard>
  );
}

// Feed rows remount as they scroll; a card asks for its matches once.
const matchesByCard = new Map<string, VaultMatchesForRequestResult>();

function useVaultMatches(environmentId: EnvironmentId, item: SecretRequestItem) {
  const key = JSON.stringify([environmentId, item.threadId, item.id]);
  const allowed = useAtomValue(
    serverEnvironment.vaultMatchesForRequest.permissionAtom(environmentId),
  );
  const fetchMatches = useAtomCommand(serverEnvironment.vaultMatchesForRequest, {
    reportFailure: false,
  });
  const [matches, setMatches] = useState(() => matchesByCard.get(key) ?? null);
  const store = useEffectEvent((result: Awaited<ReturnType<typeof fetchMatches>>) => {
    if (result._tag !== "Success") return;
    matchesByCard.set(key, result.value);
    setMatches(result.value);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the environment for this card's vault matches once
  useEffect(() => {
    if (!allowed || matchesByCard.has(key)) return;
    void fetchMatches({
      environmentId,
      input: { threadId: item.threadId, turnItemId: item.id },
    }).then(store);
  }, [allowed, key, fetchMatches, environmentId, item.threadId, item.id]);
  return allowed ? matches : null;
}

/** The vault state of a pending card's form. Entries hold one value, so only a single-value card offers them. */
export function useVaultSecretOptions(input: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretRequestItem;
  /** The secret provider the value is read from; null while it is typed. */
  readonly source: SecretRequestSource | null;
  readonly submitting: boolean;
  readonly setError: (error: string | null) => void;
}) {
  const { environmentId, item } = input;
  const typed = input.source === null;
  const vault = useVaultMatches(environmentId, item);
  const projectId = useThreadShell(scopeThreadRef(environmentId, item.threadId))?.projectId ?? null;
  const projects = useProjects();
  const projectTitle = (id: ProjectId) =>
    projects.find((project) => project.environmentId === environmentId && project.id === id)?.title;
  const [saveDraft, setSaveDraft] = useState<VaultDraft | null>(null);
  const [siteText, setSiteText] = useState(() => secretRequestSiteDraft(item));
  const showsSite = secretRequestShowsSite(item);
  // A value read from a secret provider is not typed, so choosing one drops the form.
  if (!typed && saveDraft !== null) setSaveDraft(null);
  const options = secretRequestVaultOptions({
    hasFields: item.fields !== undefined,
    typed,
    vault,
  });
  return {
    vault,
    options,
    projectId,
    projectTitle,
    submitting: input.submitting,
    showsSite,
    siteText,
    setSiteText: (text: string) => {
      setSiteText(text);
      input.setError(null);
    },
    saveDraft,
    setSaveDraft: (draft: VaultDraft | null) => {
      setSaveDraft(draft);
      input.setError(null);
    },
    editSave: (patch: Partial<VaultDraft>) => {
      setSaveDraft((current) => (current === null ? current : { ...current, ...patch }));
      input.setError(null);
    },
    /** A value read through `source`, with its site. */
    referenceReply: (source: SecretRequestSource, reference: string): SecretRequestReply =>
      showsSite
        ? { type: "reference", source, reference, site: siteText }
        : { type: "reference", source, reference },
    /** The typed answer with its site, kept in the vault too while Save to vault is on. */
    saveReply: (values: Readonly<Record<string, string>>): SecretRequestReply =>
      !showsSite
        ? { type: "save", values }
        : saveDraft === null
          ? { type: "save", values, site: siteText }
          : { type: "save", values, site: siteText, saveToVault: saveDraft },
  };
}

type VaultSecretOptions = ReturnType<typeof useVaultSecretOptions>;

export function VaultSecretMatches(props: {
  readonly vault: VaultSecretOptions;
  readonly send: (reply: SecretRequestReply) => unknown;
}) {
  const { projectId, projectTitle } = props.vault;
  const currentProjectTitle = projectId === null ? undefined : projectTitle(projectId);
  return props.vault.options.matches.map((match) => (
    <VaultMatchRow
      key={match.entry.id}
      match={match}
      disabled={props.vault.submitting}
      projectTitle={projectTitle}
      currentProjectTitle={currentProjectTitle}
      onUse={(alsoAllowProject) =>
        void props.send({ type: "vault", entryId: match.entry.id, alsoAllowProject })
      }
    />
  ));
}

export function VaultSaveToVault(props: { readonly vault: VaultSecretOptions }) {
  const gt = useGT();
  const { vault, options, saveDraft, setSaveDraft, editSave, projectId, projectTitle, submitting } =
    props.vault;
  const saveIssue = saveDraft === null ? null : vaultSaveFromRequestIssue(saveDraft);
  const currentProjectTitle = projectId === null ? undefined : projectTitle(projectId);
  return (
    <>
      {props.vault.showsSite ? (
        <SecretSiteField
          value={props.vault.siteText}
          editable={!submitting}
          onChange={props.vault.setSiteText}
        />
      ) : null}
      {vault !== null && options.offerSaveToVault ? (
        <View className="flex-row items-center justify-between gap-3">
          <Text className="flex-1 font-sans text-sm text-foreground">{gt`Save to vault`}</Text>
          <ThemedSwitch
            accessibilityLabel={gt`Save to vault`}
            disabled={submitting}
            value={saveDraft !== null}
            onValueChange={(on) => setSaveDraft(on ? vaultDraftForRequest(vault) : null)}
          />
        </View>
      ) : null}
      {saveDraft !== null ? (
        <View className="gap-3">
          <SegmentedControl
            options={KINDS.map((kind) => ({ value: kind, label: VAULT_KIND_LABELS[kind] }))}
            selected={saveDraft.kind}
            onSelect={(kind) => editSave({ kind })}
          />
          <TextInput
            accessibilityLabel={gt`Name`}
            value={saveDraft.name}
            placeholder={vaultNamePlaceholder(saveDraft)}
            editable={!submitting}
            autoCapitalize="none"
            autoCorrect={false}
            onChangeText={(name) => editSave({ name })}
          />
          {saveDraft.kind === "token" ? null : (
            <TextInput
              accessibilityLabel={gt`Username`}
              value={saveDraft.username}
              placeholder={gt`Username`}
              editable={!submitting}
              autoCapitalize="none"
              autoCorrect={false}
              onChangeText={(username) => editSave({ username })}
            />
          )}
          <TextInput
            accessibilityLabel={gt`Domains`}
            value={saveDraft.domains}
            placeholder="example.com"
            editable={!submitting}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            onChangeText={(domains) => editSave({ domains })}
          />
          {projectId === null ? null : (
            <SegmentedControl
              options={[
                { value: "global", label: gt`All projects` },
                { value: "project", label: currentProjectTitle ?? gt`This project` },
              ]}
              selected={saveDraft.scope === "global" ? "global" : "project"}
              onSelect={(value) =>
                editSave({ scope: value === "global" ? "global" : { projects: [projectId] } })
              }
            />
          )}
          {saveIssue?.kind === "invalid" ? (
            <Text className="font-sans text-sm text-danger-foreground">{saveIssue.message}</Text>
          ) : null}
        </View>
      ) : null}
    </>
  );
}

/** What a value may be typed into pages on; empty is any site. */
function SecretSiteField(props: {
  readonly value: string;
  readonly editable: boolean;
  readonly onChange: (text: string) => void;
}) {
  const m = useMessages();
  const label = m(SECRET_REQUEST_SITE_LABEL);
  const issue = secretRequestSiteIssue(props.value, m);
  return (
    <View className="gap-1.5">
      <Text className="font-sans text-xs text-foreground-muted">{label}</Text>
      <TextInput
        accessibilityLabel={label}
        value={props.value}
        placeholder={m(SECRET_REQUEST_ANY_SITE)}
        editable={props.editable}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="url"
        onChangeText={props.onChange}
      />
      {issue !== null ? (
        <Text accessibilityRole="alert" className="font-sans text-sm text-danger-foreground">
          {issue}
        </Text>
      ) : null}
    </View>
  );
}

function VaultMatchRow(props: {
  readonly match: VaultRequestMatch;
  readonly disabled: boolean;
  readonly projectTitle: (projectId: ProjectId) => string | undefined;
  readonly currentProjectTitle: string | undefined;
  readonly onUse: (alsoAllowProject: boolean) => void;
}) {
  const gt = useGT();
  const { entry, inScope } = props.match;
  const details = [
    vaultEntryDetails(entry),
    inScope ? "" : vaultScopeLabel(entry.scope, props.projectTitle),
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <View className="gap-2 rounded-2xl border border-border px-3 py-2.5">
      <View className="gap-0.5">
        <Text className="font-t3-medium text-sm text-foreground" numberOfLines={1}>
          {entry.name}
        </Text>
        {details ? (
          <Text className="font-sans text-xs text-foreground-muted" numberOfLines={2}>
            {details}
          </Text>
        ) : null}
      </View>
      <Button
        label={
          inScope
            ? gt({ context: "verb, use this vault entry" })`Use`
            : gt`Also allow in ${{ project: props.currentProjectTitle ?? gt`this project` }}`
        }
        disabled={props.disabled}
        onPress={() => props.onUse(!inScope)}
      />
    </View>
  );
}
