// fwai: installed plugins. Each install or approved revision lives on disk under
// `<userdata>/plugins/<id>/revisions/<contentRevision>/` and never changes; the database names the
// revision a plugin serves. Sources are inspected first into a staging folder, and confirming
// re-hashes that folder against the revision the owner saw, so a swapped package is refused.
import {
  type AuthAccountPrincipal,
  type AuthSessionId,
  FWAI_PLUGIN_MAX_ZIP_BYTES,
  type FwaiPluginApprovePendingInput,
  type FwaiPluginConfirmInstallInput,
  type FwaiPluginEvent,
  type FwaiPluginInspection,
  type FwaiPluginKvEntry,
  type FwaiPluginManifest,
  type FwaiPluginPermission,
  type FwaiPluginPrepareZipUploadResult,
  type FwaiPluginSource,
  type FwaiPluginSourceKind,
  type FwaiPluginSummary,
  type FwaiPluginTool,
  FWAI_PLUGIN_UPLOAD_ROUTE_PREFIX,
  FwaiPluginError,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { isCollaboratorPrincipal } from "../../threadShare/ThreadAccessPolicy.ts";
import {
  canonicalJson,
  contentRevision,
  downloadZip,
  makeBundle,
  type PluginBundle,
  readLocalBundle,
  readStoredBundle,
  readStoredFiles,
  readZipBundle,
  sha256Hex,
  writeBundle,
} from "./pluginFiles.ts";
import * as Store from "./pluginStore.ts";
import * as PluginToolWorkers from "./tools/PluginToolWorkers.ts";

const STAGING_TTL_MS = 15 * 60 * 1000;
const PLUGINS_OFF =
  "Plugins are turned off on this environment. The owner turns them on in Settings → Labs → Plugins.";
const UPLOAD_TTL_MS = 10 * 60 * 1000;

export interface PluginCaller {
  readonly principal?: AuthAccountPrincipal | undefined;
  readonly sessionId: AuthSessionId;
}

interface Staged {
  readonly pluginId: string;
  readonly revision: string;
  readonly sourceKind: FwaiPluginSourceKind;
  readonly sourceRef: string | null;
  readonly directory: string;
  readonly sessionId: string;
  readonly expiresAt: number;
}

interface Upload {
  readonly sessionId: string;
  readonly sizeBytes: number;
  readonly expiresAt: number;
  received: boolean;
}

export type PluginDocument =
  | { readonly _tag: "ok"; readonly html: Uint8Array; readonly summary: FwaiPluginSummary }
  | { readonly _tag: "unavailable" }
  | { readonly _tag: "integrity" };

export type UploadOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly status: number; readonly detail: string };

type KvWrite = {
  readonly pluginId: string;
  readonly key: string;
  readonly expectedRevision?: number | undefined;
  readonly by: "plugin" | "agent";
  /** A tool's write: inside the write's transaction, the plugin must still serve this revision. */
  readonly activeRevision?: string | undefined;
};

/** One tool sessions may use now: its plugin is on, intact and at `revision`, and so is the switch. */
export interface FwaiPluginToolEntry {
  readonly pluginId: string;
  readonly pluginName: string;
  readonly revision: string;
  readonly tool: FwaiPluginTool;
}

export interface FwaiPluginToolCatalog {
  readonly entries: ReadonlyArray<FwaiPluginToolEntry>;
  /** `readOnly` tools, and the others. */
  readonly counts: { readonly query: number; readonly call: number };
}

const EMPTY_TOOL_CATALOG: FwaiPluginToolCatalog = {
  entries: [],
  counts: { query: 0, call: 0 },
};

/** The active revision's `tools.js`, read and hashed with the rest of its files. */
export interface FwaiPluginToolsModule {
  readonly summary: FwaiPluginSummary;
  readonly revision: string;
  readonly manifest: FwaiPluginManifest;
  readonly source: string;
}

/**
 * While Labs → Plugins (`fwaiPluginsEnabled`) is off, the service acts as if no plugin system
 * existed: lists and subscriptions are empty, documents and uploads are unavailable and every
 * other call fails `disabled`. Installed plugins and their data stay as they are for when it is on.
 */
export class FwaiPluginService extends Context.Service<
  FwaiPluginService,
  {
    readonly prepareZipUpload: (
      caller: PluginCaller,
      input: { readonly sizeBytes: number },
    ) => Effect.Effect<FwaiPluginPrepareZipUploadResult, FwaiPluginError>;
    /** The upload route's body for an upload this session prepared; read only once accepted. */
    readonly receiveUpload: <E>(
      uploadId: string,
      sessionId: string,
      body: Stream.Stream<Uint8Array, E>,
    ) => Effect.Effect<UploadOutcome>;
    readonly inspectSource: (
      caller: PluginCaller,
      input: { readonly source: FwaiPluginSource },
    ) => Effect.Effect<FwaiPluginInspection, FwaiPluginError>;
    readonly confirmInstall: (
      caller: PluginCaller,
      input: FwaiPluginConfirmInstallInput,
    ) => Effect.Effect<FwaiPluginSummary, FwaiPluginError>;
    readonly inspectPendingRevision: (
      caller: PluginCaller,
      input: { readonly pluginId: string },
    ) => Effect.Effect<FwaiPluginInspection, FwaiPluginError>;
    readonly approvePendingRevision: (
      caller: PluginCaller,
      input: FwaiPluginApprovePendingInput,
    ) => Effect.Effect<FwaiPluginSummary, FwaiPluginError>;
    readonly discardPendingRevision: (
      caller: PluginCaller,
      input: { readonly pluginId: string },
    ) => Effect.Effect<FwaiPluginSummary, FwaiPluginError>;
    readonly setEnabled: (
      caller: PluginCaller,
      input: { readonly pluginId: string; readonly enabled: boolean },
    ) => Effect.Effect<FwaiPluginSummary, FwaiPluginError>;
    readonly uninstall: (
      caller: PluginCaller,
      input: { readonly pluginId: string },
    ) => Effect.Effect<void, FwaiPluginError>;
    readonly list: (
      caller: PluginCaller,
    ) => Effect.Effect<{ readonly plugins: ReadonlyArray<FwaiPluginSummary> }, FwaiPluginError>;
    /** A snapshot, then every plugin change; KV changes only for `pluginId`, with its entries. */
    readonly subscribe: (
      caller: PluginCaller,
      input: { readonly pluginId?: string | undefined },
    ) => Stream.Stream<FwaiPluginEvent, FwaiPluginError>;
    /**
     * An agent's new plugin or update: always a pending revision for the owner to approve. A
     * plugin the owner installed keeps serving its active revision meanwhile.
     */
    readonly stageAgentRevision: (input: {
      readonly manifestJson: string;
      readonly html: Uint8Array;
      readonly tools?: Uint8Array | undefined;
    }) => Effect.Effect<FwaiPluginSummary, FwaiPluginError>;
    /** Fails `disabled` while Labs → Plugins is off. */
    readonly requireEnabled: Effect.Effect<void, FwaiPluginError>;
    /** Every plugin, for an agent's tool; its gate keeps other accounts' runs out. */
    readonly agentList: Effect.Effect<ReadonlyArray<FwaiPluginSummary>, FwaiPluginError>;
    /** Agents may turn off or remove only plugins an agent created. */
    readonly agentSetEnabled: (input: {
      readonly pluginId: string;
      readonly enabled: boolean;
    }) => Effect.Effect<FwaiPluginSummary, FwaiPluginError>;
    readonly agentUninstall: (input: {
      readonly pluginId: string;
    }) => Effect.Effect<void, FwaiPluginError>;
    /** The plugin, when it is on, intact and was granted `permission`. */
    readonly requireUsable: (
      pluginId: string,
      permission: FwaiPluginPermission,
    ) => Effect.Effect<FwaiPluginSummary, FwaiPluginError>;
    readonly kvGet: (
      pluginId: string,
      key: string,
    ) => Effect.Effect<FwaiPluginKvEntry | null, FwaiPluginError>;
    readonly kvList: (
      pluginId: string,
    ) => Effect.Effect<ReadonlyArray<FwaiPluginKvEntry>, FwaiPluginError>;
    readonly kvSet: (
      input: KvWrite & { readonly value: unknown },
    ) => Effect.Effect<{ readonly revision: number }, FwaiPluginError>;
    readonly kvDelete: (
      input: KvWrite,
    ) => Effect.Effect<{ readonly revision: number }, FwaiPluginError>;
    /**
     * Reads the served revision's files once and re-hashes those bytes; a mismatch marks the
     * plugin broken until it is installed again.
     */
    readonly readDocument: (pluginId: string, revision: string) => Effect.Effect<PluginDocument>;
    /** The tools sessions may use now, kept in memory; no query. */
    readonly toolCatalog: Effect.Effect<FwaiPluginToolCatalog>;
    /** The catalog each time it changes, from the next change on. */
    readonly toolCatalogChanges: Stream.Stream<FwaiPluginToolCatalog>;
    /**
     * For a tool call: the active revision's files, re-hashed as `readDocument` does; a mismatch
     * marks the plugin broken and publishes it.
     */
    readonly readToolsModule: (
      pluginId: string,
    ) => Effect.Effect<FwaiPluginToolsModule, FwaiPluginError>;
    /** The plugin, when the switch is on and it is still enabled, intact and at `revision`. */
    readonly requireToolRevision: (
      pluginId: string,
      revision: string,
    ) => Effect.Effect<FwaiPluginSummary, FwaiPluginError>;
  }
>()("t3/fwai/plugins/FwaiPluginService") {}

const storeFailed = (cause: unknown) =>
  Effect.logWarning("plugin store failed", { cause }).pipe(
    Effect.andThen(Effect.fail(Store.pluginError("unsupported", "The plugin store failed."))),
  );

const isPluginError = Schema.is(FwaiPluginError);
const decodeStoredManifest = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/** Store and file errors become one plugin error; plugin errors pass through. */
const orStoreFailed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.catchIf(
      (cause: E): cause is Exclude<E, FwaiPluginError> => !isPluginError(cause),
      storeFailed,
    ),
  );

const make = Effect.fn("FwaiPluginService.make")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const pluginsOn = settings.getSettings.pipe(
    Effect.map((current) => current.fwaiPluginsEnabled),
    Effect.orElseSucceed(() => false),
  );
  const requireOn = Effect.flatMap(pluginsOn, (on) =>
    on ? Effect.void : Effect.fail(Store.pluginError("disabled", PLUGINS_OFF)),
  );
  /** Every entry point but the listings, documents and uploads, which answer as if empty. */
  const whileOn =
    <Args extends ReadonlyArray<unknown>, A>(
      run: (...args: Args) => Effect.Effect<A, FwaiPluginError>,
    ) =>
    (...args: Args) =>
      Effect.andThen(requireOn, run(...args));
  const root = path.join(config.stateDir, "plugins");
  const stagingRoot = path.join(root, ".staging");
  const revisionDir = (pluginId: string, revision: string) =>
    path.join(root, pluginId, "revisions", revision);
  const workers = yield* PluginToolWorkers.PluginToolWorkers;
  const events = yield* PubSub.unbounded<FwaiPluginEvent>();
  const lifecycle = yield* Semaphore.make(1);

  // The tool catalog follows every published plugin change and the switch, so reading it needs
  // no query; it changes only when what sessions may use changes.
  const known = new Map<string, FwaiPluginSummary>();
  let switchOn = false;
  let catalog = EMPTY_TOOL_CATALOG;
  let catalogKey = canonicalJson(catalog.entries);
  const catalogChanges = yield* PubSub.unbounded<FwaiPluginToolCatalog>();
  const refreshCatalog = Effect.suspend(() => {
    const entries: Array<FwaiPluginToolEntry> = [];
    if (switchOn) {
      for (const plugin of [...known.values()].sort((a, b) => a.id.localeCompare(b.id))) {
        if (
          !plugin.enabled ||
          plugin.activeRevision === null ||
          plugin.integrityError !== null ||
          plugin.manifest?.tools === undefined
        ) {
          continue;
        }
        for (const tool of plugin.manifest.tools) {
          entries.push({
            pluginId: plugin.id,
            pluginName: plugin.manifest.name,
            revision: plugin.activeRevision,
            tool,
          });
        }
      }
    }
    const key = canonicalJson(entries);
    if (key === catalogKey) return Effect.void;
    catalogKey = key;
    const readOnly = entries.filter((entry) => entry.tool.readOnly === true).length;
    catalog = { entries, counts: { query: readOnly, call: entries.length - readOnly } };
    return PubSub.publish(catalogChanges, catalog).pipe(Effect.asVoid);
  });
  const publish = (event: FwaiPluginEvent) =>
    PubSub.publish(events, event).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          if (event._tag === "plugin") known.set(event.plugin.id, event.plugin);
          else if (event._tag === "removed") known.delete(event.pluginId);
          else return Effect.void;
          return refreshCatalog;
        }),
      ),
    );
  const inspections = new Map<string, Staged>();
  const uploads = new Map<string, Upload>();
  const fileServices = Effect.provideService(FileSystem.FileSystem, fs);
  const withFiles = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(fileServices, Effect.provideService(Path.Path, path));

  // Staging survives no restart: a source is inspected again.
  yield* fs.remove(stagingRoot, { recursive: true }).pipe(Effect.ignore);

  const ownerOnly = (caller: PluginCaller) =>
    isCollaboratorPrincipal(caller.principal)
      ? Effect.fail(
          Store.pluginError("permission_denied", "Only the environment's owner manages plugins."),
        )
      : Effect.void;

  const uploadPath = (uploadId: string) => path.join(stagingRoot, "uploads", `${uploadId}.zip`);

  const sweep = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const [id, staged] of inspections) {
      if (staged.expiresAt > now) continue;
      inspections.delete(id);
      yield* fs.remove(staged.directory, { recursive: true }).pipe(Effect.ignore);
    }
    for (const [id, upload] of uploads) {
      if (upload.expiresAt > now) continue;
      uploads.delete(id);
      yield* fs.remove(uploadPath(id)).pipe(Effect.ignore);
    }
  });

  /** Keeps only the revisions the row names; older ones go once replaced. */
  const pruneRevisions = Effect.fn("FwaiPluginService.pruneRevisions")(function* (
    summary: FwaiPluginSummary,
  ) {
    const directory = path.join(root, summary.id, "revisions");
    const keep = new Set([summary.activeRevision, summary.pendingRevision]);
    const names = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
    for (const name of names) {
      if (!keep.has(name))
        yield* fs.remove(path.join(directory, name), { recursive: true }).pipe(Effect.ignore);
    }
  });

  const sha256 = (bytes: Uint8Array | null) => (bytes === null ? null : sha256Hex(bytes));

  /** What the review shows of tools: present only when either revision has them. */
  const toolDiffs = Effect.fn("FwaiPluginService.toolDiffs")(function* (
    bundle: PluginBundle,
    existing: FwaiPluginSummary | null,
  ) {
    const before = existing?.manifest ?? null;
    const beforeTools = new Map((before?.tools ?? []).map((tool) => [tool.name, tool]));
    const afterTools = bundle.manifest.tools ?? [];
    const comparable = (tool: FwaiPluginTool) =>
      canonicalJson({
        title: tool.title ?? null,
        description: tool.description,
        inputSchema: tool.inputSchema,
        readOnly: tool.readOnly === true,
      });
    const activeTools =
      existing?.activeRevision === null || existing === null
        ? null
        : yield* withFiles(readStoredFiles(revisionDir(existing.id, existing.activeRevision))).pipe(
            Effect.map((files) => files.tools),
            Effect.orElseSucceed(() => null),
          );
    const toolsDiff =
      before?.tools === undefined && bundle.manifest.tools === undefined
        ? undefined
        : {
            added: afterTools
              .filter((tool) => !beforeTools.has(tool.name))
              .map((tool) => tool.name),
            removed: [...beforeTools.keys()].filter(
              (name) => !afterTools.some((tool) => tool.name === name),
            ),
            changed: afterTools
              .filter((tool) => {
                const old = beforeTools.get(tool.name);
                return old !== undefined && comparable(old) !== comparable(tool);
              })
              .map((tool) => tool.name),
            codeChanged:
              existing?.activeRevision !== null &&
              existing !== null &&
              sha256(activeTools) !== sha256(bundle.tools),
          };
    const beforeDomains = before?.toolDomains ?? [];
    const afterDomains = bundle.manifest.toolDomains ?? [];
    const toolDomainsDiff =
      before?.toolDomains === undefined && bundle.manifest.toolDomains === undefined
        ? undefined
        : {
            added: afterDomains.filter((domain) => !beforeDomains.includes(domain)),
            removed: beforeDomains.filter((domain) => !afterDomains.includes(domain)),
          };
    return {
      ...(toolsDiff === undefined ? {} : { toolsDiff }),
      ...(toolDomainsDiff === undefined ? {} : { toolDomainsDiff }),
    };
  });

  /** Loads `tools.js` once with no host functions; its declared tools must be exported functions. */
  const inspectTools = (bundle: PluginBundle) =>
    bundle.tools === null || bundle.manifest.tools === undefined
      ? Effect.void
      : workers.inspect(
          bundle.manifest.id,
          new TextDecoder().decode(bundle.tools),
          bundle.manifest.tools.map((tool) => tool.name),
        );

  const inspectionFor = Effect.fn("FwaiPluginService.inspection")(function* (
    bundle: PluginBundle,
    existingRow: Store.PluginRow | null,
  ) {
    const existing = existingRow === null ? null : Store.summaryOf(existingRow);
    const granted = new Set(existing?.approvedPermissions ?? []);
    const requested = new Set(bundle.manifest.permissions);
    const before = existing?.manifest ?? null;
    const beforeSchema = before?.kvSchema ?? {};
    const afterSchema = bundle.manifest.kvSchema ?? {};
    const incompatible =
      existing === null ? [] : yield* Store.incompatibleKeys(sql, existing.id, bundle.manifest);
    return {
      contentRevision: bundle.revision,
      manifest: bundle.manifest,
      existingPlugin: existing,
      permissionDiff: {
        added: bundle.manifest.permissions.filter((permission) => !granted.has(permission)),
        removed: [...granted].filter((permission) => !requested.has(permission)),
      },
      agentGuideDiff: {
        changed: (before?.agentGuide ?? null) !== (bundle.manifest.agentGuide ?? null),
        before: before?.agentGuide ?? null,
        after: bundle.manifest.agentGuide ?? null,
      },
      kvSchemaDiff: {
        added: Object.keys(afterSchema).filter((key) => !Object.hasOwn(beforeSchema, key)),
        removed: Object.keys(beforeSchema).filter((key) => !Object.hasOwn(afterSchema, key)),
        changed: Object.keys(afterSchema).filter(
          (key) =>
            Object.hasOwn(beforeSchema, key) &&
            canonicalJson(beforeSchema[key]) !== canonicalJson(afterSchema[key]),
        ),
      },
      incompatibleKvKeys: incompatible,
      inspectedKvSeq: existing?.kvSeq ?? null,
      ...(yield* toolDiffs(bundle, existing)),
    } satisfies FwaiPluginInspection;
  });

  const kvDeletedEvents = (
    pluginId: string,
    keys: ReadonlyArray<string>,
    revision: number | null,
  ) =>
    revision === null
      ? Effect.void
      : Effect.forEach(
          keys,
          (key) => publish({ _tag: "kv", pluginId, key, revision, deleted: true }),
          {
            discard: true,
          },
        );

  /**
   * Inside the activation transaction: `delete_incompatible` names the KV sequence the owner
   * inspected, so keys written since then are never deleted unseen.
   */
  const applyKvAction = Effect.fn("FwaiPluginService.applyKvAction")(function* (
    existing: Store.PluginRow | null,
    manifest: FwaiPluginManifest,
    input: {
      readonly incompatibleKvAction?: string | undefined;
      readonly expectedKvSeq?: number | undefined;
    },
    now: string,
  ) {
    const none = { keys: [] as ReadonlyArray<string>, revision: null as number | null };
    if (input.incompatibleKvAction !== "delete_incompatible") return none;
    if (
      input.expectedKvSeq === undefined ||
      (existing !== null && input.expectedKvSeq !== existing.kv_seq)
    ) {
      return yield* Store.pluginError(
        "kv_seq_mismatch",
        "The plugin's storage changed since it was inspected; inspect it again.",
      );
    }
    if (existing === null) return none;
    const keys = yield* Store.incompatibleKeys(sql, existing.plugin_id, manifest);
    return { keys, revision: yield* Store.deleteKeys(sql, existing.plugin_id, keys, now) };
  });

  /** Re-hashes `directory` against what the owner saw, then makes it the active revision. */
  const activateFrom = Effect.fn("FwaiPluginService.activateFrom")(
    function* (input: {
      readonly directory: string;
      readonly revision: string;
      readonly expectedRevision: string;
      readonly sourceKind: (existing: Store.PluginRow | null) => FwaiPluginSourceKind;
      readonly sourceRef: (existing: Store.PluginRow | null) => string | null;
      readonly incompatibleKvAction?: string | undefined;
      readonly expectedKvSeq?: number | undefined;
      readonly reviewedTools?: true | undefined;
    }) {
      if (input.revision !== input.expectedRevision) {
        return yield* Store.pluginError(
          "revision_mismatch",
          "This is not the revision that was inspected.",
        );
      }
      const now = yield* Store.nowIso;
      const result = yield* sql.withTransaction(
        Effect.gen(function* () {
          const bundle = yield* withFiles(readStoredBundle(input.directory, input.revision)).pipe(
            Effect.mapError((cause) =>
              cause._tag === "FwaiPluginError" && cause.code === "integrity_error"
                ? Store.pluginError(
                    "revision_mismatch",
                    "The package changed after it was inspected.",
                  )
                : cause,
            ),
          );
          // A client that cannot show tools cannot approve them.
          if (bundle.manifest.tools !== undefined && input.reviewedTools !== true) {
            return yield* Store.pluginError(
              "unsupported",
              "Update fwai to review this plugin's tools.",
            );
          }
          const existing = yield* Store.getPlugin(sql, bundle.manifest.id);
          const deleted = yield* applyKvAction(existing, bundle.manifest, input, now);
          const target = revisionDir(bundle.manifest.id, bundle.revision);
          if (target !== input.directory) yield* withFiles(writeBundle(target, bundle));
          const summary = yield* Store.activate(sql, {
            pluginId: bundle.manifest.id,
            sourceKind: input.sourceKind(existing),
            sourceRef: input.sourceRef(existing),
            revision: bundle.revision,
            manifest: bundle.manifest,
            now,
          });
          return { summary, deleted };
        }),
      );
      yield* pruneRevisions(result.summary);
      yield* kvDeletedEvents(result.summary.id, result.deleted.keys, result.deleted.revision);
      yield* publish({ _tag: "plugin", plugin: result.summary });
      return result.summary;
    },
    orStoreFailed,
    lifecycle.withPermits(1),
  );

  const prepareZipUpload: FwaiPluginService["Service"]["prepareZipUpload"] = Effect.fn(
    "FwaiPluginService.prepareZipUpload",
  )(function* (caller, input) {
    yield* ownerOnly(caller);
    yield* sweep;
    const uploadId = yield* random.uuidV4();
    const expiresAt = (yield* Clock.currentTimeMillis) + UPLOAD_TTL_MS;
    uploads.set(uploadId, {
      sessionId: caller.sessionId,
      sizeBytes: input.sizeBytes,
      expiresAt,
      received: false,
    });
    return { uploadId, relativeUrl: `${FWAI_PLUGIN_UPLOAD_ROUTE_PREFIX}/${uploadId}`, expiresAt };
  });

  const receiveUpload = Effect.fn("FwaiPluginService.receiveUpload")(function* <E>(
    uploadId: string,
    sessionId: string,
    body: Stream.Stream<Uint8Array, E>,
  ) {
    yield* sweep;
    const upload = uploads.get(uploadId);
    if (
      upload === undefined ||
      upload.sessionId !== sessionId ||
      upload.received ||
      !(yield* pluginsOn)
    ) {
      return { ok: false, status: 404, detail: "Not Found" } as const;
    }
    upload.received = true;
    const target = uploadPath(uploadId);
    let size = 0;
    const stored = yield* fs
      .makeDirectory(path.dirname(target), { recursive: true, mode: 0o700 })
      .pipe(
        Effect.andThen(
          body.pipe(
            Stream.mapError(() => "read" as const),
            Stream.tap((chunk) => {
              size += chunk.byteLength;
              return size > Math.min(upload.sizeBytes, FWAI_PLUGIN_MAX_ZIP_BYTES)
                ? Effect.fail("size" as const)
                : Effect.void;
            }),
            Stream.run(fs.sink(target, { flag: "wx", mode: 0o600 })),
          ),
        ),
        Effect.as(true),
        Effect.catch((cause) => Effect.succeed(cause === "size" ? ("size" as const) : false)),
      );
    if (stored !== true || size !== upload.sizeBytes) {
      uploads.delete(uploadId);
      yield* fs.remove(target).pipe(Effect.ignore);
      return stored === "size" || (stored === true && size !== upload.sizeBytes)
        ? ({
            ok: false,
            status: 413,
            detail: "The upload does not match its declared size.",
          } as const)
        : ({ ok: false, status: 500, detail: "The upload could not be stored." } as const);
    }
    return { ok: true } as const;
  });

  const inspectSource: FwaiPluginService["Service"]["inspectSource"] = Effect.fn(
    "FwaiPluginService.inspectSource",
  )(function* (caller, input) {
    yield* ownerOnly(caller);
    yield* sweep;
    const inspectionId = yield* random.uuidV4();
    const directory = path.join(stagingRoot, inspectionId);
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
    const source = input.source;
    const loaded = yield* Effect.gen(function* () {
      switch (source._tag) {
        case "zip": {
          const upload = uploads.get(source.uploadId);
          if (upload === undefined || upload.sessionId !== caller.sessionId || !upload.received) {
            return yield* Store.pluginError("not_found", "Upload the archive first.");
          }
          uploads.delete(source.uploadId);
          const bundle = yield* withFiles(readZipBundle(uploadPath(source.uploadId))).pipe(
            Effect.ensuring(fs.remove(uploadPath(source.uploadId)).pipe(Effect.ignore)),
          );
          return { bundle, sourceKind: "zip" as const, sourceRef: null };
        }
        case "url": {
          const archive = path.join(directory, "download.zip");
          yield* withFiles(downloadZip(source.url, archive));
          const bundle = yield* withFiles(readZipBundle(archive)).pipe(
            Effect.ensuring(fs.remove(archive).pipe(Effect.ignore)),
          );
          return { bundle, sourceKind: "url" as const, sourceRef: source.url };
        }
        case "local": {
          const bundle = yield* withFiles(readLocalBundle(source.path));
          return { bundle, sourceKind: "local" as const, sourceRef: source.path };
        }
      }
    }).pipe(
      Effect.tap((loaded) => inspectTools(loaded.bundle)),
      Effect.onError(() => fs.remove(directory, { recursive: true }).pipe(Effect.ignore)),
    );
    yield* withFiles(writeBundle(directory, loaded.bundle));
    inspections.set(inspectionId, {
      pluginId: loaded.bundle.manifest.id,
      revision: loaded.bundle.revision,
      sourceKind: loaded.sourceKind,
      sourceRef: loaded.sourceRef,
      directory,
      sessionId: caller.sessionId,
      expiresAt: (yield* Clock.currentTimeMillis) + STAGING_TTL_MS,
    });
    const existing = yield* Store.getPlugin(sql, loaded.bundle.manifest.id);
    return { inspectionId, ...(yield* inspectionFor(loaded.bundle, existing)) };
  }, orStoreFailed);

  const confirmInstall: FwaiPluginService["Service"]["confirmInstall"] = Effect.fn(
    "FwaiPluginService.confirmInstall",
  )(function* (caller, input) {
    yield* ownerOnly(caller);
    yield* sweep;
    const staged = inspections.get(input.inspectionId);
    if (staged === undefined || staged.sessionId !== caller.sessionId) {
      return yield* Store.pluginError(
        "not_found",
        "Inspect the plugin again: that inspection expired.",
      );
    }
    const summary = yield* activateFrom({
      directory: staged.directory,
      revision: staged.revision,
      expectedRevision: input.expectedRevision,
      sourceKind: () => staged.sourceKind,
      sourceRef: () => staged.sourceRef,
      incompatibleKvAction: input.incompatibleKvAction,
      expectedKvSeq: input.expectedKvSeq,
      reviewedTools: input.reviewedTools,
    });
    inspections.delete(input.inspectionId);
    yield* fs.remove(staged.directory, { recursive: true }).pipe(Effect.ignore);
    return summary;
  });

  const requirePending = Effect.fn("FwaiPluginService.requirePending")(function* (
    pluginId: string,
  ) {
    const row = yield* Store.requirePlugin(sql, pluginId);
    if (row.pending_revision === null) {
      return yield* Store.pluginError("not_found", "This plugin has no revision waiting.");
    }
    return { row, revision: row.pending_revision };
  });

  const inspectPendingRevision: FwaiPluginService["Service"]["inspectPendingRevision"] = Effect.fn(
    "FwaiPluginService.inspectPendingRevision",
  )(function* (caller, input) {
    yield* ownerOnly(caller);
    const { row, revision } = yield* requirePending(input.pluginId);
    const bundle = yield* withFiles(
      readStoredBundle(revisionDir(row.plugin_id, revision), revision),
    );
    yield* inspectTools(bundle);
    return yield* inspectionFor(bundle, row.active_revision === null ? null : row);
  }, orStoreFailed);

  const approvePendingRevision: FwaiPluginService["Service"]["approvePendingRevision"] = Effect.fn(
    "FwaiPluginService.approvePendingRevision",
  )(function* (caller, input) {
    yield* ownerOnly(caller);
    const { row, revision } = yield* orStoreFailed(requirePending(input.pluginId));
    return yield* activateFrom({
      directory: revisionDir(row.plugin_id, revision),
      revision,
      expectedRevision: input.expectedRevision,
      // An owner's plugin stays theirs: approving an agent's update does not hand it to agents.
      sourceKind: (existing) => existing?.source_kind ?? "agent",
      sourceRef: (existing) => existing?.source_ref ?? null,
      incompatibleKvAction: input.incompatibleKvAction,
      expectedKvSeq: input.expectedKvSeq,
      reviewedTools: input.reviewedTools,
    });
  });

  const removePlugin = Effect.fn("FwaiPluginService.removePlugin")(function* (pluginId: string) {
    yield* Store.deletePlugin(sql, pluginId);
    yield* fs.remove(path.join(root, pluginId), { recursive: true }).pipe(Effect.ignore);
    yield* publish({ _tag: "removed", pluginId });
  });

  const discardPendingRevision: FwaiPluginService["Service"]["discardPendingRevision"] = Effect.fn(
    "FwaiPluginService.discardPendingRevision",
  )(
    function* (caller, input) {
      yield* ownerOnly(caller);
      const { row } = yield* requirePending(input.pluginId);
      const now = yield* Store.nowIso;
      if (row.active_revision === null) {
        const summary = Store.summaryOf(row);
        yield* removePlugin(row.plugin_id);
        return { ...summary, pendingRevision: null, pendingManifest: null };
      }
      yield* Store.clearPending(sql, row.plugin_id, now);
      const summary = Store.summaryOf((yield* Store.getPlugin(sql, row.plugin_id))!);
      yield* pruneRevisions(summary);
      yield* publish({ _tag: "plugin", plugin: summary });
      return summary;
    },
    orStoreFailed,
    lifecycle.withPermits(1),
  );

  const changeEnabled = Effect.fn("FwaiPluginService.changeEnabled")(
    function* (pluginId: string, enabled: boolean, agent: boolean) {
      const row = yield* Store.requirePlugin(sql, pluginId);
      if (agent && row.source_kind !== "agent") {
        return yield* Store.pluginError(
          "agent_forbidden",
          "Only the owner turns this plugin on or off.",
        );
      }
      if (enabled && row.active_revision === null) {
        return yield* Store.pluginError("disabled", "Approve the plugin's revision first.");
      }
      yield* Store.setEnabled(sql, pluginId, enabled, yield* Store.nowIso);
      const summary = Store.summaryOf((yield* Store.getPlugin(sql, pluginId))!);
      yield* publish({ _tag: "plugin", plugin: summary });
      return summary;
    },
    orStoreFailed,
    lifecycle.withPermits(1),
  );

  const removeAs = Effect.fn("FwaiPluginService.removeAs")(
    function* (pluginId: string, agent: boolean) {
      const row = yield* Store.requirePlugin(sql, pluginId);
      if (agent && row.source_kind !== "agent") {
        return yield* Store.pluginError("agent_forbidden", "Only the owner removes this plugin.");
      }
      yield* removePlugin(pluginId);
    },
    orStoreFailed,
    lifecycle.withPermits(1),
  );

  const list: FwaiPluginService["Service"]["list"] = Effect.fn("FwaiPluginService.list")(
    function* (caller) {
      yield* ownerOnly(caller);
      if (!(yield* pluginsOn)) return { plugins: [] };
      return { plugins: yield* orStoreFailed(Store.listPlugins(sql)) };
    },
  );

  const subscribe: FwaiPluginService["Service"]["subscribe"] = (caller, input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* ownerOnly(caller);
        // Subscribed before the switch and the snapshot are read, so no change between is lost.
        const subscription = yield* PubSub.subscribe(events);
        const switches = yield* settings.subscribeChanges;
        let on = yield* pluginsOn;
        const snapshot = Effect.gen(function* () {
          if (!on) return { _tag: "snapshot", plugins: [] } satisfies FwaiPluginEvent;
          const plugins = yield* orStoreFailed(Store.listPlugins(sql));
          const watched =
            input.pluginId === undefined
              ? undefined
              : plugins.find((plugin) => plugin.id === input.pluginId);
          const kv =
            watched === undefined
              ? undefined
              : yield* orStoreFailed(Store.listKv(sql, watched.id, watched.manifest));
          return {
            _tag: "snapshot",
            plugins,
            ...(kv === undefined ? {} : { kv }),
          } satisfies FwaiPluginEvent;
        });
        const first: FwaiPluginEvent = yield* snapshot;
        const changes = Stream.merge(
          Stream.fromSubscription(subscription).pipe(
            Stream.filter((event) => event._tag !== "kv" || event.pluginId === input.pluginId),
          ),
          switches.pipe(Stream.map((current) => current.fwaiPluginsEnabled)),
        );
        // Turning the switch over sends a new snapshot: the plugins, or none while off.
        return Stream.concat(
          Stream.make(first),
          changes.pipe(
            Stream.mapEffect(
              (change): Effect.Effect<ReadonlyArray<FwaiPluginEvent>, FwaiPluginError> => {
                if (typeof change !== "boolean") return Effect.succeed(on ? [change] : []);
                if (change === on) return Effect.succeed([]);
                on = change;
                return Effect.map(snapshot, (next) => [next]);
              },
            ),
            Stream.flattenIterable,
          ),
        );
      }),
    );

  const stageAgentRevision: FwaiPluginService["Service"]["stageAgentRevision"] = Effect.fn(
    "FwaiPluginService.stageAgentRevision",
  )(
    function* (input) {
      const bundle = yield* makeBundle(input.manifestJson, input.html, input.tools ?? null);
      yield* inspectTools(bundle);
      yield* withFiles(writeBundle(revisionDir(bundle.manifest.id, bundle.revision), bundle));
      const previous = yield* Store.getPlugin(sql, bundle.manifest.id);
      const summary = yield* Store.stagePending(sql, {
        pluginId: bundle.manifest.id,
        revision: bundle.revision,
        manifest: bundle.manifest,
        now: yield* Store.nowIso,
      });
      if (previous?.pending_revision !== bundle.revision) yield* pruneRevisions(summary);
      yield* publish({ _tag: "plugin", plugin: summary });
      return summary;
    },
    orStoreFailed,
    lifecycle.withPermits(1),
  );

  const requireUsable: FwaiPluginService["Service"]["requireUsable"] = Effect.fn(
    "FwaiPluginService.requireUsable",
  )(function* (pluginId, permission) {
    const summary = Store.summaryOf(yield* Store.requirePlugin(sql, pluginId));
    if (!summary.enabled || summary.activeRevision === null) {
      return yield* Store.pluginError("disabled", "This plugin is turned off.");
    }
    if (summary.integrityError !== null) {
      return yield* Store.pluginError("integrity_error", summary.integrityError);
    }
    if (!summary.approvedPermissions.includes(permission)) {
      return yield* Store.pluginError(
        "permission_denied",
        `This plugin was not granted ${permission}.`,
      );
    }
    return summary;
  }, orStoreFailed);

  const kvGet: FwaiPluginService["Service"]["kvGet"] = Effect.fn("FwaiPluginService.kvGet")(
    function* (pluginId, key) {
      const row = yield* Store.requirePlugin(sql, pluginId);
      return yield* Store.getKv(sql, pluginId, key, Store.summaryOf(row).manifest);
    },
    orStoreFailed,
  );

  const kvList: FwaiPluginService["Service"]["kvList"] = Effect.fn("FwaiPluginService.kvList")(
    function* (pluginId) {
      const row = yield* Store.requirePlugin(sql, pluginId);
      return yield* Store.listKv(sql, pluginId, Store.summaryOf(row).manifest);
    },
    orStoreFailed,
  );

  const requireToolRevision: FwaiPluginService["Service"]["requireToolRevision"] = Effect.fn(
    "FwaiPluginService.requireToolRevision",
  )(function* (pluginId, revision) {
    yield* requireOn;
    const row = yield* Store.requirePlugin(sql, pluginId);
    if (row.enabled !== 1 || row.active_revision !== revision || row.integrity_error !== null) {
      return yield* Store.pluginError(
        "disabled",
        "The plugin was turned off or changed during this call.",
      );
    }
    return Store.summaryOf(row);
  }, orStoreFailed);

  /** A tool's write checks its revision in the same transaction as the write. */
  const guardWrite = (input: KvWrite) =>
    input.activeRevision === undefined
      ? Effect.void
      : requireToolRevision(input.pluginId, input.activeRevision);

  const kvSet: FwaiPluginService["Service"]["kvSet"] = Effect.fn("FwaiPluginService.kvSet")(
    function* (input) {
      const now = yield* Store.nowIso;
      const entry = yield* sql.withTransaction(
        Effect.andThen(guardWrite(input), Store.setKv(sql, { ...input, now })),
      );
      yield* publish({
        _tag: "kv",
        pluginId: input.pluginId,
        key: input.key,
        revision: entry.revision,
        entry,
      });
      return { revision: entry.revision };
    },
    orStoreFailed,
  );

  const kvDelete: FwaiPluginService["Service"]["kvDelete"] = Effect.fn(
    "FwaiPluginService.kvDelete",
  )(function* (input) {
    const now = yield* Store.nowIso;
    const revision = yield* sql.withTransaction(
      Effect.andThen(guardWrite(input), Store.deleteKv(sql, { ...input, now })),
    );
    if (revision === null) {
      return { revision: (yield* Store.requirePlugin(sql, input.pluginId)).kv_seq };
    }
    yield* publish({
      _tag: "kv",
      pluginId: input.pluginId,
      key: input.key,
      revision,
      deleted: true,
    });
    return { revision };
  }, orStoreFailed);

  const readDocument: FwaiPluginService["Service"]["readDocument"] = Effect.fn(
    "FwaiPluginService.readDocument",
  )(
    function* (pluginId, revision) {
      if (!(yield* pluginsOn)) return { _tag: "unavailable" } as const;
      const row = yield* Store.getPlugin(sql, pluginId);
      if (
        row === null ||
        row.enabled !== 1 ||
        row.active_revision !== revision ||
        row.integrity_error !== null
      ) {
        return { _tag: "unavailable" } as const;
      }
      const files = yield* withFiles(readStoredFiles(revisionDir(pluginId, revision))).pipe(
        Effect.option,
      );
      if (
        files._tag === "Some" &&
        contentRevision(files.value.manifestBytes, files.value.html, files.value.tools) === revision
      ) {
        return { _tag: "ok", html: files.value.html, summary: Store.summaryOf(row) } as const;
      }
      yield* Effect.logWarning("plugin files no longer match their revision", {
        pluginId,
        revision,
      });
      yield* Store.setIntegrityError(
        sql,
        pluginId,
        "The plugin's files changed on disk.",
        yield* Store.nowIso,
      );
      const summary = yield* Store.getPlugin(sql, pluginId);
      if (summary !== null) yield* publish({ _tag: "plugin", plugin: Store.summaryOf(summary) });
      return { _tag: "integrity" } as const;
    },
    Effect.catch((cause) =>
      Effect.logWarning("plugin document failed", { cause }).pipe(
        Effect.as({ _tag: "unavailable" } as const),
      ),
    ),
  );

  const markBroken = Effect.fn("FwaiPluginService.markBroken")(function* (pluginId: string) {
    yield* Store.setIntegrityError(
      sql,
      pluginId,
      "The plugin's files changed on disk.",
      yield* Store.nowIso,
    );
    const row = yield* Store.getPlugin(sql, pluginId);
    if (row !== null) yield* publish({ _tag: "plugin", plugin: Store.summaryOf(row) });
  });

  const readToolsModule: FwaiPluginService["Service"]["readToolsModule"] = Effect.fn(
    "FwaiPluginService.readToolsModule",
  )(function* (pluginId) {
    const row = yield* Store.requirePlugin(sql, pluginId);
    const summary = Store.summaryOf(row);
    if (!summary.enabled || row.active_revision === null) {
      return yield* Store.pluginError("disabled", "This plugin is turned off.");
    }
    if (row.integrity_error !== null) {
      return yield* Store.pluginError("integrity_error", row.integrity_error);
    }
    const revision = row.active_revision;
    const files = yield* withFiles(readStoredFiles(revisionDir(pluginId, revision))).pipe(
      Effect.option,
    );
    if (
      files._tag === "None" ||
      contentRevision(files.value.manifestBytes, files.value.html, files.value.tools) !== revision
    ) {
      yield* Effect.logWarning("plugin files no longer match their revision", {
        pluginId,
        revision,
      });
      yield* markBroken(pluginId);
      return yield* Store.pluginError("integrity_error", "The plugin's files changed on disk.");
    }
    if (summary.manifest?.tools === undefined || files.value.tools === null) {
      return yield* Store.pluginError("not_found", "This plugin has no tools.");
    }
    return {
      summary,
      revision,
      manifest: summary.manifest,
      source: new TextDecoder().decode(files.value.tools),
    };
  }, orStoreFailed);

  // An older server ignores `tools`, hashes without `tools.js` and marks such a plugin broken.
  // Back on this version, a plugin whose files and manifest are as approved works again.
  const recheckIntegrity = Effect.gen(function* () {
    const rows = yield* sql<Store.PluginRow>`SELECT * FROM fwai_plugins
      WHERE integrity_error IS NOT NULL AND active_revision IS NOT NULL`;
    for (const row of rows) {
      const revision = row.active_revision!;
      const bundle = yield* withFiles(
        readStoredBundle(revisionDir(row.plugin_id, revision), revision),
      ).pipe(Effect.option);
      if (bundle._tag === "None" || row.active_manifest_json === null) continue;
      const stored = decodeStoredManifest(row.active_manifest_json);
      if (
        stored._tag === "None" ||
        canonicalJson(stored.value) !== canonicalJson(bundle.value.manifest)
      ) {
        continue;
      }
      yield* Store.clearIntegrityError(sql, row.plugin_id, yield* Store.nowIso);
      yield* Effect.logInfo("plugin files match their revision again", { pluginId: row.plugin_id });
    }
  }).pipe(
    lifecycle.withPermits(1),
    Effect.catch((cause) => Effect.logWarning("plugin integrity re-check failed", { cause })),
  );

  const setEnabled: FwaiPluginService["Service"]["setEnabled"] = Effect.fn(
    "FwaiPluginService.setEnabled",
  )(function* (caller, input) {
    yield* ownerOnly(caller);
    return yield* changeEnabled(input.pluginId, input.enabled, false);
  });
  const uninstall: FwaiPluginService["Service"]["uninstall"] = Effect.fn(
    "FwaiPluginService.uninstall",
  )(function* (caller, input) {
    yield* ownerOnly(caller);
    return yield* removeAs(input.pluginId, false);
  });
  const agentList: FwaiPluginService["Service"]["agentList"] = Effect.andThen(
    requireOn,
    orStoreFailed(Store.listPlugins(sql)),
  );
  const agentSetEnabled: FwaiPluginService["Service"]["agentSetEnabled"] = Effect.fn(
    "FwaiPluginService.agentSetEnabled",
  )(function* (input) {
    return yield* changeEnabled(input.pluginId, input.enabled, true);
  });
  const agentUninstall: FwaiPluginService["Service"]["agentUninstall"] = Effect.fn(
    "FwaiPluginService.agentUninstall",
  )(function* (input) {
    return yield* removeAs(input.pluginId, true);
  });

  yield* recheckIntegrity;
  for (const plugin of yield* Store.listPlugins(sql).pipe(Effect.orElseSucceed(() => []))) {
    known.set(plugin.id, plugin);
  }
  // Subscribed before the switch is read, so no change between is lost.
  const switches = yield* settings.subscribeChanges;
  switchOn = yield* pluginsOn;
  yield* refreshCatalog;
  yield* switches.pipe(
    Stream.runForEach((current) => {
      if (current.fwaiPluginsEnabled === switchOn) return Effect.void;
      switchOn = current.fwaiPluginsEnabled;
      return refreshCatalog;
    }),
    Effect.forkScoped,
  );

  return FwaiPluginService.of({
    prepareZipUpload: whileOn(prepareZipUpload),
    receiveUpload,
    inspectSource: whileOn(inspectSource),
    confirmInstall: whileOn(confirmInstall),
    inspectPendingRevision: whileOn(inspectPendingRevision),
    approvePendingRevision: whileOn(approvePendingRevision),
    discardPendingRevision: whileOn(discardPendingRevision),
    setEnabled: whileOn(setEnabled),
    uninstall: whileOn(uninstall),
    list,
    subscribe,
    stageAgentRevision: whileOn(stageAgentRevision),
    requireEnabled: requireOn,
    agentList,
    agentSetEnabled: whileOn(agentSetEnabled),
    agentUninstall: whileOn(agentUninstall),
    requireUsable: whileOn(requireUsable),
    kvGet: whileOn(kvGet),
    kvList: whileOn(kvList),
    kvSet: whileOn(kvSet),
    kvDelete: whileOn(kvDelete),
    readDocument,
    toolCatalog: Effect.sync(() => catalog),
    toolCatalogChanges: Stream.fromPubSub(catalogChanges),
    readToolsModule: whileOn(readToolsModule),
    requireToolRevision,
  });
});

/** The service with the tool workers it inspects `tools.js` in, which the tool runner shares. */
export const layer = Layer.effect(FwaiPluginService, make()).pipe(
  Layer.provideMerge(PluginToolWorkers.layer),
);
