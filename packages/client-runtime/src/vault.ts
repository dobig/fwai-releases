import {
  VAULT_DOMAINS_MAX,
  VAULT_NAME_MAX_LENGTH,
  VAULT_VALUE_MAX_LENGTH,
  type ProjectId,
  type VaultCreateInput,
  type VaultDelivery,
  type VaultEntryKind,
  type VaultEntrySummary,
  type VaultMatchesForRequestResult,
  type VaultRequestMatch,
  type VaultSaveFromRequest,
  type VaultScope,
  type VaultSyncEnvironment,
  type VaultSyncState,
  type VaultSyncStatus,
  type VaultUpdateInput,
  type SecretRequestAnswerInput,
  type VaultEntryId,
} from "@t3tools/contracts";
import { mSource, msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";

import type {
  SecretRequestItem,
  SecretRequestReply,
  SecretRequestSource,
} from "./secretRequest.ts";

/** The Settings form. `value` is always empty when editing: a stored value never reaches a client. */
export interface VaultDraft {
  readonly name: string;
  readonly kind: VaultEntryKind;
  readonly username: string;
  /** As typed: hosts or URLs separated by commas, spaces or new lines. */
  readonly domains: string;
  readonly scope: VaultScope;
  readonly value: string;
}

export const EMPTY_VAULT_DRAFT: VaultDraft = {
  name: "",
  kind: "password",
  username: "",
  domains: "",
  scope: "global",
  value: "",
};

export const VAULT_KIND_LABELS: Readonly<Record<VaultEntryKind, string>> = {
  password: "Password",
  token: "Token",
  note: "Note",
};

export const VAULT_DELIVERY_LABELS: Readonly<Record<VaultDelivery, string>> = {
  secretRef: msg("As a reference"),
  file: msg("As a file"),
  form_fill: msg("Typed into a page"),
};

export function vaultDraftFromEntry(entry: VaultEntrySummary): VaultDraft {
  return {
    name: entry.name,
    kind: entry.kind,
    username: entry.username ?? "",
    domains: entry.domains.join(", "),
    scope: entry.scope,
    value: "",
  };
}

function hostOf(token: string): string {
  const withoutScheme = token.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  const host = withoutScheme.split(/[/?#]/, 1)[0] ?? "";
  return host.replace(/:\d+$/, "").replace(/\.$/, "").toLowerCase();
}

/** Hosts from what the user typed; a pasted URL keeps only its host. */
export function parseVaultDomains(text: string): string[] {
  const hosts = text
    .split(/[\s,]+/)
    .map(hostOf)
    .filter((host) => host !== "");
  return [...new Set(hosts)];
}

/** What a name left empty becomes: the first domain, for a password. */
function vaultNameFallback(draft: Pick<VaultDraft, "kind" | "domains">): string | undefined {
  return draft.kind === "password" ? parseVaultDomains(draft.domains)[0] : undefined;
}

export function vaultNamePlaceholder(
  draft: Pick<VaultDraft, "kind" | "domains">,
  resolve: M = mSource,
): string {
  if (draft.kind === "token") return "GITHUB_TOKEN";
  return vaultNameFallback(draft) ?? resolve(msg("Name"));
}

function resolvedName(draft: VaultDraft): string {
  return draft.name.trim() || vaultNameFallback(draft) || "";
}

/** A token has no username, so switching to one drops it. */
function resolvedUsername(draft: VaultDraft): string {
  return draft.kind === "token" ? "" : draft.username.trim();
}

export type VaultDraftIssue =
  /** A required field is empty; the form only disables Save. */
  { readonly kind: "incomplete" } | { readonly kind: "invalid"; readonly message: string };

export function vaultDraftIssue(
  draft: VaultDraft,
  mode: "create" | "edit",
  resolve: M = mSource,
): VaultDraftIssue | null {
  const name = resolvedName(draft);
  if (name === "" || (mode === "create" && draft.value === "")) return { kind: "incomplete" };
  if (name.length > VAULT_NAME_MAX_LENGTH) {
    return {
      kind: "invalid",
      message: resolve(msg`Use at most ${{ max: VAULT_NAME_MAX_LENGTH }} characters.`),
    };
  }
  if (draft.value.length > VAULT_VALUE_MAX_LENGTH) {
    return { kind: "invalid", message: resolve(msg("That value is too long.")) };
  }
  if (parseVaultDomains(draft.domains).length > VAULT_DOMAINS_MAX) {
    return {
      kind: "invalid",
      message: resolve(msg`Use at most ${{ max: VAULT_DOMAINS_MAX }} domains.`),
    };
  }
  if (draft.scope !== "global" && draft.scope.projects.length === 0) {
    return { kind: "invalid", message: resolve(msg("Choose at least one project.")) };
  }
  return null;
}

export function vaultCreateInput(draft: VaultDraft): VaultCreateInput {
  const username = resolvedUsername(draft);
  return {
    name: resolvedName(draft),
    kind: draft.kind,
    ...(username === "" ? {} : { username }),
    domains: parseVaultDomains(draft.domains),
    scope: draft.scope,
    value: draft.value,
  };
}

function sameScope(left: VaultScope, right: VaultScope): boolean {
  if (left === "global" || right === "global") return left === right;
  const ids = new Set<ProjectId>(left.projects);
  return ids.size === new Set(right.projects).size && right.projects.every((id) => ids.has(id));
}

function sameList(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

/**
 * Only what changed. An empty value keeps the stored one; a cleared username is sent as `null`.
 * Returns `null` when nothing changed.
 */
export function vaultUpdateInput(
  entry: VaultEntrySummary,
  draft: VaultDraft,
): VaultUpdateInput | null {
  const name = resolvedName(draft);
  const username = resolvedUsername(draft);
  const domains = parseVaultDomains(draft.domains);
  const input: VaultUpdateInput = {
    id: entry.id,
    ...(name === entry.name ? {} : { name }),
    ...(draft.kind === entry.kind ? {} : { kind: draft.kind }),
    ...(username === (entry.username ?? "") ? {} : { username: username === "" ? null : username }),
    ...(sameList(domains, entry.domains) ? {} : { domains }),
    ...(sameScope(draft.scope, entry.scope) ? {} : { scope: draft.scope }),
    ...(draft.value === "" ? {} : { value: draft.value }),
  };
  return Object.keys(input).length === 1 ? null : input;
}

export function toggleVaultScopeProject(scope: VaultScope, projectId: ProjectId): VaultScope {
  const projects = scope === "global" ? [] : scope.projects;
  return {
    projects: projects.includes(projectId)
      ? projects.filter((id) => id !== projectId)
      : [...projects, projectId],
  };
}

export function vaultScopeLabel(
  scope: VaultScope,
  projectTitle: (projectId: ProjectId) => string | undefined,
  resolve: M = mSource,
): string {
  if (scope === "global") return resolve(msg("All projects"));
  return scope.projects.map((id) => projectTitle(id) ?? resolve(msg("Removed project"))).join(", ");
}

export function sortVaultEntries(
  entries: ReadonlyArray<VaultEntrySummary>,
): ReadonlyArray<VaultEntrySummary> {
  return [...entries].sort((left, right) =>
    left.name.localeCompare(right.name, undefined, { sensitivity: "base" }),
  );
}

export interface SecretRequestVaultOptions {
  /** Saved entries the card offers to use instead of typing. */
  readonly matches: ReadonlyArray<VaultRequestMatch>;
  /** Whether the card offers to keep the typed value in the vault. */
  readonly offerSaveToVault: boolean;
}

/**
 * What a secret request card offers from the vault. An entry holds one value, so a card with
 * `fields` offers neither; a value read from a secret provider is not typed, so it is not saved.
 */
export function secretRequestVaultOptions(input: {
  readonly hasFields: boolean;
  readonly typed: boolean;
  readonly vault: VaultMatchesForRequestResult | null;
}): SecretRequestVaultOptions {
  if (input.hasFields || input.vault === null) return { matches: [], offerSaveToVault: false };
  const { matches } = input.vault;
  return { matches, offerSaveToVault: input.typed && matches.length === 0 };
}

/** A request card's **Save to vault** form, prefilled from what the server suggested. */
export function vaultDraftForRequest(
  suggestions: Pick<VaultMatchesForRequestResult, "suggestedName" | "suggestedDomains">,
): VaultDraft {
  return {
    ...EMPTY_VAULT_DRAFT,
    name: suggestions.suggestedName ?? "",
    domains: suggestions.suggestedDomains.join(", "),
  };
}

/** The card's own input carries the value, so the draft's `value` is ignored. */
export function vaultSaveFromRequestIssue(
  draft: VaultDraft,
  resolve: M = mSource,
): VaultDraftIssue | null {
  return vaultDraftIssue({ ...draft, value: "" }, "edit", resolve);
}

export function vaultSaveFromRequest(draft: VaultDraft): VaultSaveFromRequest {
  const { value: _value, ...save } = vaultCreateInput(draft);
  return save;
}

export function vaultEntryDetails(entry: Pick<VaultEntrySummary, "username" | "domains">): string {
  return [entry.username, entry.domains.join(", ")].filter(Boolean).join(" · ");
}

/** Shown wherever sync is offered: what fwai Connect can and cannot do with the vault. */
export const VAULT_SYNC_NOTICE = msg(
  "Secrets are stored only on your machines. fwai can't read or restore them: if you lose every machine that has them, they can't be recovered.",
);

export const VAULT_SYNC_JOIN_CHOICE_LABEL = msg("Share secrets with my other machines");
export const VAULT_SYNC_JOIN_CHOICE_DESCRIPTION = msg(
  "Allow this machine to use the secrets saved on your other machines signed in to this account.",
);

export const VAULT_SYNC_STATE_PRESENTATION: Readonly<
  Record<VaultSyncState, { readonly label: string; readonly description?: string }>
> = {
  unavailable: {
    label: msg("Not available"),
    description: msg("Link this environment through fwai Connect to sync secrets."),
  },
  off: { label: msg("Off") },
  waiting: {
    label: msg("Waiting"),
    description: msg("Waiting for another of your machines to come online."),
  },
  on: { label: msg("On") },
  needs_rejoin: {
    label: msg("Needs rejoining"),
    description: msg(
      "This machine's sync keys are missing. Rejoin while another of your machines is online.",
    ),
  },
};

export type VaultSyncAction = "join" | "leave" | "turnOff" | "rotate" | "revoke";

/** `join` is **Rejoin** in `needs_rejoin`. Leaving is always possible once joined. */
/** The "Share secrets with my other machines" switch: on once this machine has joined. */
export function vaultSyncShared(state: VaultSyncState): boolean {
  return state === "waiting" || state === "on" || state === "needs_rejoin";
}

export function vaultSyncActions(state: VaultSyncState): ReadonlyArray<VaultSyncAction> {
  switch (state) {
    case "unavailable":
      return [];
    case "off":
      return ["join"];
    case "waiting":
      return ["leave"];
    case "needs_rejoin":
      return ["join", "leave"];
    case "on":
      return ["revoke", "rotate", "leave", "turnOff"];
  }
}

export function vaultSyncProblemMessage(
  problem: NonNullable<VaultSyncStatus["problem"]>,
  resolve: M = mSource,
): string {
  switch (problem.reason) {
    case "relay_unreachable":
      return resolve(msg("Could not reach fwai Connect. Sync resumes when it is reachable."));
    case "quota_entry_size":
      return problem.entryName === undefined
        ? resolve(msg("An entry is over 64 KB and does not sync."))
        : resolve(msg`${{ entry: problem.entryName }} is over 64 KB and does not sync.`);
    case "quota_entry_count":
      return resolve(msg("Sync holds at most 1000 entries. New entries stay on this machine."));
    case "quota_total_size":
      return resolve(
        msg("Synced entries are over 10 MB in total. New changes stay on this machine."),
      );
  }
}

export function vaultSyncPendingLabel(pendingUploads: number, resolve: M = mSource): string | null {
  if (pendingUploads <= 0) return null;
  return resolve(
    msg`${plural(
      { count: pendingUploads },
      {
        one: part`${{ count: pendingUploads }} change waiting to upload`,
        other: part`${{ count: pendingUploads }} changes waiting to upload`,
      },
    )}`,
  );
}

export interface VaultSyncEnvironmentRow {
  readonly environmentId: VaultSyncEnvironment["environmentId"];
  readonly label: string;
  readonly detail: string | undefined;
  readonly canRevoke: boolean;
}

/** This machine first, then the others by name; unknown environments get a generic name. */
export function vaultSyncEnvironmentRows(
  status: Pick<VaultSyncStatus, "state" | "environments">,
  labelOf: (environmentId: VaultSyncEnvironment["environmentId"]) => string | undefined,
  resolve: M = mSource,
): ReadonlyArray<VaultSyncEnvironmentRow> {
  const canRevoke = vaultSyncActions(status.state).includes("revoke");
  return status.environments
    .map((environment) => ({
      environmentId: environment.environmentId,
      label: labelOf(environment.environmentId) ?? resolve(msg("Another machine")),
      detail: environment.isThis
        ? resolve(msg("This machine"))
        : environment.hasKey
          ? undefined
          : resolve(msg("Waiting for its key")),
      canRevoke: canRevoke && !environment.isThis,
      isThis: environment.isThis,
    }))
    .sort((left, right) =>
      left.isThis !== right.isThis
        ? left.isThis
          ? -1
          : 1
        : left.label.localeCompare(right.label, undefined, { sensitivity: "base" }),
    )
    .map(({ isThis: _isThis, ...row }) => row);
}

/** `relative` is the client's own rendering of `previous.replacedAt`, such as "2h ago". */
export function vaultPreviousVersionLabel(
  previous: NonNullable<VaultEntrySummary["previous"]>,
  relative: string,
  resolve: M = mSource,
): string {
  return previous.reason === "deleted"
    ? resolve(msg("Deleted on another machine"))
    : resolve(msg`Replaced by a newer change ${{ when: relative }}`);
}

export interface VaultSyncConfirmation {
  readonly title: string;
  readonly message: string;
  readonly confirmText: string;
  readonly destructive: boolean;
}

export const vaultSyncConfirmations = {
  revoke: (machine: string, resolve: M = mSource): VaultSyncConfirmation => ({
    title: resolve(msg`Revoke ${{ machine }}?`),
    message: resolve(
      msg(
        "It stops receiving changes, but it may still hold the values it already has. Change those passwords.",
      ),
    ),
    confirmText: resolve(msg("Revoke")),
    destructive: true,
  }),
  rotate: {
    title: msg("Rotate the sync key?"),
    message: msg(
      "Do this if the key may have been read on one of your machines, for example by an agent. Every joined machine gets the new key.",
    ),
    confirmText: msg("Rotate key"),
    destructive: false,
  },
  turnOff: {
    title: msg("Turn off sync everywhere?"),
    message: msg(
      "This deletes the synced copies in fwai Connect. Every machine keeps its own entries.",
    ),
    confirmText: msg("Turn off"),
    destructive: true,
  },
} as const;

/**
 * The vault's answers to a secret request card, beside its typed and reference answers. `site` is
 * the card's site row as the user left it: what the value may be typed into pages on.
 */
export type VaultSecretRequestReply =
  /** A typed value with its site, also kept in the vault while **Save to vault** is on. */
  | {
      readonly type: "save";
      readonly values: Readonly<Record<string, string>>;
      /** Left out, the server binds the site it recorded on the card. */
      readonly site?: string;
      readonly saveToVault?: VaultDraft;
    }
  /** A value read through a secret provider, with its site. */
  | {
      readonly type: "reference";
      readonly source: SecretRequestSource;
      readonly reference: string;
      readonly site: string;
    }
  | { readonly type: "vault"; readonly entryId: VaultEntryId; readonly alsoAllowProject?: boolean };

export const isVaultReply = (reply: SecretRequestReply): reply is VaultSecretRequestReply =>
  reply.type === "vault" ||
  (reply.type === "save" && ("saveToVault" in reply || "site" in reply)) ||
  (reply.type === "reference" && "site" in reply);

/**
 * Whether a pending card shows the site row: a single value handed to the agent as a reference,
 * typed or read through a secret provider, which it may type into a page. File requests and cards
 * with fields are never typed into pages.
 */
export const secretRequestShowsSite = (
  item: Pick<SecretRequestItem, "delivery" | "fields" | "vault">,
): boolean => item.delivery !== "file" && item.fields === undefined && item.vault === undefined;

/** The site row's text when the card opens: the page the agent asked on, or empty for any site. */
export const secretRequestSiteDraft = (item: Pick<SecretRequestItem, "site">): string =>
  item.site ?? "";

/**
 * The site the server binds for the row's text: its host, null for any site, or undefined while it
 * names more than one.
 */
export function secretRequestSiteAnswer(text: string): string | null | undefined {
  const hosts = parseVaultDomains(text);
  return hosts.length > 1 ? undefined : (hosts[0] ?? null);
}

/** Why the site row cannot be sent as it is, or null. */
export const secretRequestSiteIssue = (text: string, resolve: M = mSource): string | null =>
  secretRequestSiteAnswer(text) === undefined
    ? resolve(msg("Enter one site, or clear it to allow any site."))
    : null;

export const SECRET_REQUEST_SITE_LABEL = msg("Type into pages on");
export const SECRET_REQUEST_ANY_SITE = msg("Any site");

/**
 * The answer for a vault reply, or null as for any reply that cannot be sent yet. An entry holds
 * one value, so neither answers a card with fields; a **Save to vault** form with an issue holds
 * the answer back. `answerInput` answers the typed value itself.
 */
export function vaultReplyInput<Item extends Pick<SecretRequestItem, "id" | "threadId" | "fields">>(
  item: Item,
  reply: VaultSecretRequestReply,
  answerInput: (item: Item, reply: SecretRequestReply) => SecretRequestAnswerInput | null,
): SecretRequestAnswerInput | null {
  if (item.fields !== undefined) return null;
  if (reply.type === "vault") {
    return {
      threadId: item.threadId,
      turnItemId: item.id,
      answer: {
        type: "vault",
        entryId: reply.entryId,
        ...(reply.alsoAllowProject ? { alsoAllowProject: true } : {}),
      },
    };
  }
  const site = reply.site === undefined ? undefined : secretRequestSiteAnswer(reply.site);
  if (reply.site !== undefined && site === undefined) return null;
  if (reply.type === "reference") {
    const { type, source, reference } = reply;
    const read = answerInput(item, { type, source, reference });
    if (read === null || read.answer.type !== "reference" || site === undefined) return read;
    return { ...read, answer: { type, reference: read.answer.reference, site } };
  }
  const { saveToVault } = reply;
  if (saveToVault !== undefined && vaultSaveFromRequestIssue(saveToVault) !== null) return null;
  const typed = answerInput(item, { type: "save", values: reply.values });
  if (typed === null || typed.answer.type !== "save" || !("secret" in typed.answer)) return typed;
  const { secret } = typed.answer;
  if (saveToVault !== undefined) {
    return {
      ...typed,
      answer: {
        type: "save",
        secret,
        saveToVault: vaultSaveFromRequest(saveToVault),
        ...(site === undefined ? {} : { site }),
      },
    };
  }
  return site === undefined ? typed : { ...typed, answer: { type: "save", secret, site } };
}

export type VaultRequestDisplay =
  | {
      readonly kind: "approval-pending";
      readonly entryName: string;
      /** Absent when the owner's own run asks to confirm the site. */
      readonly requestedByAccountId?: string;
      /** The entry has no domains: the answer confirms the site it may be typed into pages on. */
      readonly confirmSite: boolean;
    }
  | { readonly kind: "pending-elsewhere"; readonly label: string }
  | {
      readonly kind: "done";
      readonly outcome: "used" | "denied" | "expired";
      readonly label: string;
    };

/**
 * A request naming a vault entry is never answered with a value: the owner's run used it, a run
 * acting for `requestedByAccountId` waits for the owner to allow it, or the owner confirms the site
 * an entry without domains may be typed into pages on. Null for other requests.
 */
export function vaultRequestDisplay(
  item: Pick<SecretRequestItem, "secretStatus" | "delivery" | "vault">,
  visibility: "local" | "inherited" | "synthetic",
  resolve: M = mSource,
): VaultRequestDisplay | null {
  const { vault } = item;
  if (vault === undefined) return null;
  const name = vault.entryName;
  const confirmSite = vault.confirmSite === true;
  if (
    item.secretStatus === "pending" &&
    (vault.requestedByAccountId !== undefined || confirmSite)
  ) {
    return visibility === "local"
      ? {
          kind: "approval-pending",
          entryName: name,
          ...(vault.requestedByAccountId === undefined
            ? {}
            : { requestedByAccountId: vault.requestedByAccountId }),
          confirmSite,
        }
      : {
          kind: "pending-elsewhere",
          label: resolve(msg("Waiting for an answer in the original thread")),
        };
  }
  switch (item.secretStatus) {
    case "declined":
      return {
        kind: "done",
        outcome: "denied",
        label: resolve(msg`Denied use of ${{ name }}`),
      };
    case "cancelled":
      return {
        kind: "done",
        outcome: "expired",
        label: resolve(msg`Request to use ${{ name }} expired`),
      };
    default:
      return {
        kind: "done",
        outcome: "used",
        label:
          item.delivery === "file"
            ? resolve(msg`A command can read ${{ name }}`)
            : resolve(msg`Used ${{ name }}`),
      };
  }
}

export const vaultApprovalPrompt = (
  input: {
    /** Absent when the owner's own run asks to confirm a site. */
    readonly requesterName: string | undefined;
    readonly entryName: string;
    readonly threadTitle: string | undefined;
  },
  resolve: M = mSource,
) => {
  const { requesterName: requester, entryName: entry, threadTitle: thread } = input;
  if (requester === undefined) return resolve(msg`Type ${{ entry }} into a page?`);
  return thread
    ? resolve(msg`${{ requester }} wants to use ${{ entry }} in ${{ thread }}`)
    : resolve(msg`${{ requester }} wants to use ${{ entry }}`);
};

/** The site a `confirmSite` approval sends, or undefined while the row names none or several. */
export const vaultApprovalSite = (text: string): string | undefined =>
  secretRequestSiteAnswer(text) ?? undefined;
