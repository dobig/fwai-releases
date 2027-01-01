// The vault in a secret request card: vault approval and "Used <name>" rows, the owner-only
// pending row in a shared environment, the site the value may be typed into pages on, matching
// entries and Save to vault.
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  secretRequestFailureMessage,
  type SecretRequestDisplay,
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
import { type Msg, T, Var, msg, useGT, useMessages } from "gt-react";
import { KeyRoundIcon, LockIcon, MinusIcon } from "lucide-react";
import { useContext, useEffect, useEffectEvent, useId, useState, type ReactNode } from "react";

import { useNamedProjects } from "../../fwai/generalMode/assistantProject";
import { AskAnswerContext } from "../../fwai/botJobs/taskAsksState";
import { knownCopy } from "../../fwai/knownCopy";
import { useProjects, useThreadShell } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { isSharedEnvironmentAtom } from "../../state/sharing";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  FwaiDecisionCard,
  FwaiDecisionCardActions,
} from "../../fwai/decisionCard/FwaiDecisionCard";
import { WorkLogRow } from "../chat/WorkLog";
import { useColleagueName } from "../sharing/colleagues";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

const KIND_LABELS: Readonly<Record<VaultEntryKind, string | Msg>> = {
  password: msg({ context: "kind of saved secret" })`Password`,
  token: msg({ context: "kind of saved secret" })`Token`,
  note: msg({ context: "kind of saved secret" })`Note`,
};

const KINDS: ReadonlyArray<VaultEntryKind> = ["password", "token", "note"];

/**
 * The row a secret request card shows instead of its own, or null: a request naming a vault
 * entry is never answered with a value, and in a shared environment only the owner answers,
 * because secrets are saved on the owner's machine.
 */
export function useVaultSecretRequestRow(
  props: {
    readonly environmentId: EnvironmentId;
    readonly item: SecretRequestItem;
    readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
  },
  display: SecretRequestDisplay,
): ReactNode {
  const { item } = props;
  const m = useMessages();
  const sharedEnvironment = useAtomValue(isSharedEnvironmentAtom(props.environmentId));
  const vaultDisplay = vaultRequestDisplay(item, props.visibility, m);
  if (vaultDisplay !== null) {
    return vaultDisplay.kind === "approval-pending" ? (
      <VaultApprovalRequest
        environmentId={props.environmentId}
        item={item}
        display={vaultDisplay}
        sharedEnvironment={sharedEnvironment}
      />
    ) : (
      <WorkLogRow
        data-v2-item-type={item.type}
        icon={
          vaultDisplay.kind === "pending-elsewhere" ? (
            <LockIcon className="size-3.5 text-icon-muted" aria-hidden />
          ) : vaultDisplay.outcome === "used" ? (
            <KeyRoundIcon className="size-3.5 text-icon-muted" aria-hidden />
          ) : (
            <MinusIcon className="size-3.5 text-icon-muted" aria-hidden />
          )
        }
        label={vaultDisplay.label}
      />
    );
  }
  if (display.kind === "pending" && sharedEnvironment) {
    return (
      <WorkLogRow
        data-v2-item-type={item.type}
        icon={<LockIcon className="size-3.5 text-icon-muted" aria-hidden />}
        label={
          <>
            {item.label} · <T>Waiting for the owner</T>
          </>
        }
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
}) {
  const { item, display } = props;
  const m = useMessages();
  const permitted = useAtomValue(
    serverEnvironment.answerVaultApproval.permissionAtom(props.environmentId),
  );
  const answer = useAtomCommand(serverEnvironment.answerVaultApproval, {
    label: "answer vault approval",
  });
  const requesterName = useColleagueName(display.requestedByAccountId ?? null);
  const threadTitle = useThreadShell(scopeThreadRef(props.environmentId, item.threadId))?.title;
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [siteText, setSiteText] = useState(() => secretRequestSiteDraft(item));
  const site = vaultApprovalSite(siteText);
  const onAnswer = useContext(AskAnswerContext);
  if (props.sharedEnvironment || !permitted) {
    return (
      <WorkLogRow
        data-v2-item-type={item.type}
        icon={<LockIcon className="size-3.5 text-icon-muted" aria-hidden />}
        label={
          <T>
            Waiting for the owner to allow <Var>{display.entryName}</Var>
          </T>
        }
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
      setError(knownCopy(secretRequestFailureMessage(squashAtomCommandFailure(result), m), m));
    }
  };
  const ownRun = display.requestedByAccountId === undefined;
  const prompt = vaultApprovalPrompt(
    {
      requesterName: ownRun ? undefined : requesterName,
      entryName: display.entryName,
      threadTitle,
    },
    m,
  );
  return (
    <FwaiDecisionCard
      kind="permission"
      data-v2-item-type={item.type}
      aria-label={prompt}
      title={prompt}
      className="my-1.5"
    >
      {display.confirmSite ? (
        <SecretSiteField
          value={siteText}
          disabled={submitting}
          onChange={(text) => {
            setSiteText(text);
            setError(null);
          }}
        />
      ) : null}
      {error !== null ? (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      ) : null}
      <FwaiDecisionCardActions>
        <Button
          type="button"
          size="sm-multiline"
          variant="outline"
          disabled={submitting}
          onClick={() => void decide("deny")}
        >
          <T context="verb, refuses an approval request">Decline</T>
        </Button>
        <Button
          type="button"
          size="sm-multiline"
          disabled={submitting || (display.confirmSite && site === undefined)}
          onClick={() => void decide("allow")}
        >
          {ownRun ? (
            <T context="verb, lets the agent use the vault entry">Allow</T>
          ) : (
            <T>Approve once</T>
          )}
        </Button>
      </FwaiDecisionCardActions>
    </FwaiDecisionCard>
  );
}

// Timeline rows remount as they scroll; a card asks for its matches once.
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
  const projects = useNamedProjects(useProjects());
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
  const gt = useGT();
  const { matches } = props.vault.options;
  const { projectId, projectTitle } = props.vault;
  if (matches.length === 0) return null;
  return (
    <ul aria-label={gt`Matching vault entries`} className="flex min-w-0 flex-col gap-1.5">
      {matches.map((match) => (
        <VaultMatchRow
          key={match.entry.id}
          match={match}
          disabled={props.vault.submitting}
          projectTitle={projectTitle}
          currentProjectTitle={projectId === null ? undefined : projectTitle(projectId)}
          onUse={(alsoAllowProject) =>
            void props.send({ type: "vault", entryId: match.entry.id, alsoAllowProject })
          }
        />
      ))}
    </ul>
  );
}

export function VaultSaveToVault(props: { readonly vault: VaultSecretOptions }) {
  const m = useMessages();
  const gt = useGT();
  const formId = useId();
  const { vault, options, saveDraft, setSaveDraft, editSave, projectId, projectTitle, submitting } =
    props.vault;
  const saveIssue = saveDraft === null ? null : vaultSaveFromRequestIssue(saveDraft, m);
  return (
    <>
      {props.vault.showsSite ? (
        <SecretSiteField
          value={props.vault.siteText}
          disabled={submitting}
          onChange={props.vault.setSiteText}
        />
      ) : null}
      {vault !== null && options.offerSaveToVault ? (
        <Label>
          <Checkbox
            checked={saveDraft !== null}
            disabled={submitting}
            onCheckedChange={(checked) =>
              setSaveDraft(checked ? vaultDraftForRequest(vault) : null)
            }
          />
          {/* Its own element: base-ui 1.9 puts the checkbox's input outside the box, so a click
              aimed at the label itself would land on that input's spot. */}
          <span>
            <T>Save to vault</T>
          </span>
        </Label>
      ) : null}
      {saveDraft !== null ? (
        <fieldset disabled={submitting} className="flex min-w-0 flex-col gap-3">
          <ToggleGroup
            aria-label={gt({ context: "vault entry kind" })`Kind`}
            value={[saveDraft.kind]}
            onValueChange={(values) => {
              const kind = KINDS.find((candidate) => candidate === values[0]);
              if (kind) editSave({ kind });
            }}
          >
            {KINDS.map((kind) => (
              <Toggle key={kind} value={kind}>
                {m(KIND_LABELS[kind])}
              </Toggle>
            ))}
          </ToggleGroup>
          <div className="flex min-w-0 flex-col gap-1.5">
            <Label htmlFor={`${formId}-name`}>
              <T>Name</T>
            </Label>
            <Input
              id={`${formId}-name`}
              value={saveDraft.name}
              placeholder={vaultNamePlaceholder(saveDraft, m)}
              autoComplete="off"
              onChange={(event) => editSave({ name: event.currentTarget.value })}
            />
          </div>
          {saveDraft.kind === "token" ? null : (
            <div className="flex min-w-0 flex-col gap-1.5">
              <Label htmlFor={`${formId}-username`}>
                <T>Username</T>
              </Label>
              <Input
                id={`${formId}-username`}
                value={saveDraft.username}
                autoComplete="off"
                onChange={(event) => editSave({ username: event.currentTarget.value })}
              />
            </div>
          )}
          <div className="flex min-w-0 flex-col gap-1.5">
            <Label htmlFor={`${formId}-domains`}>
              <T>Domains</T>
            </Label>
            <Input
              id={`${formId}-domains`}
              value={saveDraft.domains}
              placeholder="example.com"
              autoComplete="off"
              onChange={(event) => editSave({ domains: event.currentTarget.value })}
            />
          </div>
          {projectId === null ? null : (
            <ToggleGroup
              aria-label={gt`Available in`}
              value={[saveDraft.scope === "global" ? "global" : "project"]}
              onValueChange={(values) => {
                if (values[0] === "global") editSave({ scope: "global" });
                else if (values[0] === "project") editSave({ scope: { projects: [projectId] } });
              }}
            >
              <Toggle value="global">
                <T>All projects</T>
              </Toggle>
              <Toggle value="project">{projectTitle(projectId) ?? gt`This project`}</Toggle>
            </ToggleGroup>
          )}
          {saveIssue?.kind === "invalid" ? (
            <p role="alert" className="text-xs text-destructive">
              {saveIssue.message}
            </p>
          ) : null}
        </fieldset>
      ) : null}
    </>
  );
}

/** What a value may be typed into pages on; empty is any site. */
function SecretSiteField(props: {
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: (text: string) => void;
}) {
  const m = useMessages();
  const id = useId();
  const issue = secretRequestSiteIssue(props.value, m);
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 items-center gap-2">
        <label htmlFor={id} className="shrink-0 text-xs text-muted-foreground">
          {m(SECRET_REQUEST_SITE_LABEL)}
        </label>
        <Input
          id={id}
          size="sm"
          value={props.value}
          placeholder={m(SECRET_REQUEST_ANY_SITE)}
          autoComplete="off"
          spellCheck={false}
          disabled={props.disabled}
          aria-invalid={issue !== null}
          onChange={(event) => props.onChange(event.currentTarget.value)}
        />
      </div>
      {issue !== null ? (
        <p role="alert" className="text-xs text-destructive">
          {issue}
        </p>
      ) : null}
    </div>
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
  const m = useMessages();
  const { entry, inScope } = props.match;
  const details = vaultEntryDetails(entry);
  return (
    <li
      data-vault-match
      className="flex min-w-0 items-center justify-between gap-2 rounded-lg border border-border/60 px-3 py-2"
    >
      <div className="flex min-w-0 flex-col">
        <span className="truncate text-sm text-foreground">{entry.name}</span>
        {details || !inScope ? (
          <span className="truncate text-xs text-muted-foreground">
            {[details, inScope ? "" : vaultScopeLabel(entry.scope, props.projectTitle, m)]
              .filter(Boolean)
              .join(" · ")}
          </span>
        ) : null}
      </div>
      <Button
        type="button"
        size="xs"
        variant="outline"
        disabled={props.disabled}
        onClick={() => props.onUse(!inScope)}
      >
        {inScope
          ? gt({ context: "verb, use this vault entry" })`Use`
          : props.currentProjectTitle
            ? gt`Also allow in ${{ project: props.currentProjectTitle }}`
            : gt`Also allow in this project`}
      </Button>
    </li>
  );
}
