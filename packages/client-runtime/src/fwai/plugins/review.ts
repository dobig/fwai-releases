// fwai: what the owner approves before a plugin revision runs (permissions, domains, tools, the
// agent guide, and for an update what changed and what to do with data it rejects), worked out
// once for web and the phone, which only draw it. It is a security review: neither client may
// show less than this.
import type {
  FwaiPluginIncompatibleKvAction,
  FwaiPluginInspection,
  FwaiPluginPermission,
  FwaiPluginTool,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

export const FWAI_PLUGIN_PERMISSION_LABELS = {
  "environment:read": msg("Read this environment's name and project names"),
  "threads:read": msg("Read your threads and their messages, and open a thread"),
  "threads:write": msg("Start threads and send messages, after you confirm each one"),
  "model:generate": msg("Generate text with this environment's model"),
  "storage:kv": msg("Keep its own data on this environment"),
} satisfies Record<FwaiPluginPermission, string>;

export const FWAI_PLUGIN_CSP_LABELS = {
  connectDomains: msg("Connects to"),
  resourceDomains: msg("Loads scripts, styles and media from"),
  frameDomains: msg("Embeds pages from"),
  baseUriDomains: msg("Uses as base URL"),
} as const;
export type FwaiPluginCspKind = keyof typeof FWAI_PLUGIN_CSP_LABELS;

export const FWAI_PLUGIN_REVIEW_COPY = {
  installTitle: (name: string, version: string) => msg`Install ${{ name }} ${{ version }}?`,
  updateTitle: (name: string, version: string) => msg`Update ${{ name }} to ${{ version }}?`,
  permissions: msg("Permissions"),
  noPermissions: msg("No permissions requested"),
  newPermission: msg({ context: "badge, a permission an update adds" })`New`,
  noLongerAsks: (list: string) => msg`No longer asks to: ${{ list }}`,
  readsThreads: msg("It can read what your threads say and pass it to any domain it can reach."),
  usesModel: msg(
    "It runs prompts on this environment's text generation model (through the gateway when gateway routing is on), which uses your model quota.",
  ),
  sendsThreadsToModel: msg("It can send what it reads from your threads to that model's provider."),
  tools: msg("Tools for your sessions"),
  toolsRunWithoutAsking: msg("Once approved, your sessions use these without asking."),
  toolsCodeChanged: msg("The tools' code changed."),
  removedTools: (list: string) => msg`Removed tools: ${{ list }}`,
  network: msg("Network"),
  noDomains: msg("Requests no outside HTTP or WebSocket domains"),
  toolDomains: msg("Its tools connect to"),
  newDomain: msg({ context: "badge, a domain an update adds" })`New`,
  removedToolDomains: (list: string) => msg`Its tools no longer connect to: ${{ list }}`,
  toolsSendStoredData: msg(
    "Its tools can read the data it keeps on this environment and send it to these domains.",
  ),
  agentGuide: msg("Shown to your session agents"),
  agentGuideBefore: msg({ context: "the agent guide before an update" })`Before`,
  agentGuideAfter: msg({ context: "the agent guide after an update" })`After`,
  storedKeys: msg("Stored data keys"),
  incompatibleData: msg("Data this version does not accept"),
  keepData: msg("Keep the existing data and approve"),
  deleteData: msg("Delete these keys and approve"),
  cancel: msg("Cancel"),
  approveUpdate: msg("Approve update"),
  install: msg({ context: "button, installs a plugin" })`Install`,
  /** Shown when the revision under review was replaced and the review was read again. */
  contentChanged: msg("The plugin changed while you were reviewing it. Review it again."),
};

export interface FwaiPluginReviewApproval {
  readonly incompatibleKvAction?: FwaiPluginIncompatibleKvAction;
  readonly expectedKvSeq?: number;
  /** Sent only when the review showed the revision's tools; the server refuses tools without it. */
  readonly reviewedTools?: true;
}

export interface FwaiPluginReview {
  /** Whether it replaces an approved revision; a first revision waiting for review is an install. */
  readonly update: boolean;
  readonly name: string;
  readonly version: string;
  readonly description: string | null;
  readonly permissions: ReadonlyArray<{
    readonly permission: FwaiPluginPermission;
    readonly added: boolean;
  }>;
  readonly removedPermissions: ReadonlyArray<FwaiPluginPermission>;
  readonly readsThreads: boolean;
  readonly usesModel: boolean;
  readonly cspDomains: ReadonlyArray<{
    readonly kind: FwaiPluginCspKind;
    readonly list: ReadonlyArray<string>;
  }>;
  readonly tools: ReadonlyArray<FwaiPluginTool>;
  /** Against the active revision; absent for an install and from servers that send no diff. */
  readonly toolMarks: {
    readonly added: ReadonlyArray<string>;
    readonly changed: ReadonlyArray<string>;
  } | null;
  readonly toolsCodeChanged: boolean;
  /** Each removed tool as `Title (name)`, or its name when it had no title. */
  readonly removedTools: ReadonlyArray<string>;
  readonly toolDomains: ReadonlyArray<{ readonly domain: string; readonly added: boolean }>;
  readonly removedToolDomains: ReadonlyArray<string>;
  readonly toolsSendStoredData: boolean;
  readonly agentGuide:
    | { readonly _tag: "text"; readonly text: string }
    | { readonly _tag: "diff"; readonly before: string; readonly after: string }
    | null;
  /** Only for an update that changes the declared keys. */
  readonly storedKeys: {
    readonly added: ReadonlyArray<string>;
    readonly removed: ReadonlyArray<string>;
    readonly changed: ReadonlyArray<string>;
  } | null;
  readonly incompatibleData: {
    readonly keys: ReadonlyArray<string>;
    /** Deleting needs the KV sequence the keys were read at. */
    readonly canDelete: boolean;
  } | null;
}

const CSP_KINDS = Object.keys(FWAI_PLUGIN_CSP_LABELS) as ReadonlyArray<FwaiPluginCspKind>;

/** Everything a review shows. `toolsDiff` and `toolDomainsDiff` are absent from older servers. */
export function fwaiPluginReview(inspection: FwaiPluginInspection): FwaiPluginReview {
  const { manifest } = inspection;
  const update = inspection.existingPlugin?.activeRevision != null;
  const permissions = manifest.permissions;
  const csp = manifest.csp ?? {};
  const toolsDiff = update ? inspection.toolsDiff : undefined;
  const toolDomainsDiff = update ? inspection.toolDomainsDiff : undefined;
  const previousTools = inspection.existingPlugin?.manifest?.tools ?? [];
  const toolDomains = manifest.toolDomains ?? [];
  const kvDiff = inspection.kvSchemaDiff;
  const kvChanged = kvDiff.added.length + kvDiff.removed.length + kvDiff.changed.length > 0;
  const guideChanged = update && inspection.agentGuideDiff.changed;
  return {
    update,
    name: manifest.name,
    version: manifest.version,
    description: manifest.description ? manifest.description : null,
    permissions: permissions.map((permission) => ({
      permission,
      added: update && inspection.permissionDiff.added.includes(permission),
    })),
    removedPermissions: update ? inspection.permissionDiff.removed : [],
    readsThreads: permissions.includes("threads:read"),
    usesModel: permissions.includes("model:generate"),
    cspDomains: CSP_KINDS.flatMap((kind) => {
      const list = csp[kind] ?? [];
      return list.length === 0 ? [] : [{ kind, list }];
    }),
    tools: manifest.tools ?? [],
    toolMarks:
      toolsDiff === undefined ? null : { added: toolsDiff.added, changed: toolsDiff.changed },
    toolsCodeChanged: (manifest.tools ?? []).length > 0 && toolsDiff?.codeChanged === true,
    removedTools: (toolsDiff?.removed ?? []).map((name) => {
      const title = previousTools.find((tool) => tool.name === name)?.title;
      return title === undefined ? name : `${title} (${name})`;
    }),
    toolDomains: toolDomains.map((domain) => ({
      domain,
      added: toolDomainsDiff?.added.includes(domain) === true,
    })),
    removedToolDomains: toolDomainsDiff?.removed ?? [],
    toolsSendStoredData: toolDomains.length > 0 && permissions.includes("storage:kv"),
    agentGuide: guideChanged
      ? {
          _tag: "diff",
          before: inspection.agentGuideDiff.before ?? "",
          after: inspection.agentGuideDiff.after ?? "",
        }
      : manifest.agentGuide !== undefined || inspection.agentGuideDiff.changed
        ? { _tag: "text", text: manifest.agentGuide ?? "" }
        : null,
    storedKeys: update && kvChanged ? kvDiff : null,
    incompatibleData:
      inspection.incompatibleKvKeys.length === 0
        ? null
        : { keys: inspection.incompatibleKvKeys, canDelete: inspection.inspectedKvSeq !== null },
  };
}

/** What approving sends, besides the plugin and `expectedRevision`. */
export function fwaiPluginReviewApproval(
  inspection: FwaiPluginInspection,
  kvAction: FwaiPluginIncompatibleKvAction,
): FwaiPluginReviewApproval {
  const reviewed =
    (inspection.manifest.tools ?? []).length > 0 ? ({ reviewedTools: true } as const) : {};
  if (inspection.incompatibleKvKeys.length === 0) return reviewed;
  if (kvAction === "delete_incompatible" && inspection.inspectedKvSeq !== null) {
    return {
      incompatibleKvAction: "delete_incompatible",
      expectedKvSeq: inspection.inspectedKvSeq,
      ...reviewed,
    };
  }
  return { incompatibleKvAction: "keep", ...reviewed };
}

/** Approving a waiting revision: exactly the one the owner read, nothing newer. */
export const fwaiPluginApprovePendingInput = (
  pluginId: string,
  inspection: FwaiPluginInspection,
  kvAction: FwaiPluginIncompatibleKvAction,
) => ({
  pluginId,
  expectedRevision: inspection.contentRevision,
  ...fwaiPluginReviewApproval(inspection, kvAction),
});

/** The revision or its stored data changed after the review was read, so it must be read again. */
export const isFwaiPluginReviewOutdated = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  error._tag === "FwaiPluginError" &&
  "code" in error &&
  (error.code === "revision_mismatch" || error.code === "kv_seq_mismatch");

export const fwaiPluginReviewTitle = (review: FwaiPluginReview, resolve: M): string =>
  resolve(
    review.update
      ? FWAI_PLUGIN_REVIEW_COPY.updateTitle(review.name, review.version)
      : FWAI_PLUGIN_REVIEW_COPY.installTitle(review.name, review.version),
  );

export const fwaiPluginRemovedPermissionsText = (review: FwaiPluginReview, resolve: M): string =>
  resolve(
    FWAI_PLUGIN_REVIEW_COPY.noLongerAsks(
      review.removedPermissions
        .map((permission) => resolve(FWAI_PLUGIN_PERMISSION_LABELS[permission]))
        .join("; "),
    ),
  );
