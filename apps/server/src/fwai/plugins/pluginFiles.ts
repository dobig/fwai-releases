// oxlint-disable effecttsgo/node-builtin-import -- revisions hash in-memory bytes synchronously; a zip entry is a Node Readable.
import * as NodeCrypto from "node:crypto";

import type * as NodeStream from "node:stream";

import * as EffectNodeStream from "@effect/platform-node/NodeStream";
import {
  FWAI_PLUGIN_MAX_HTML_BYTES,
  FWAI_PLUGIN_MAX_TOOLS_JS_BYTES,
  FWAI_PLUGIN_MAX_ZIP_BYTES,
  FWAI_PLUGIN_MAX_ZIP_ENTRIES,
  FwaiPluginManifest,
} from "@t3tools/contracts";
import { readMcpAppCsp } from "@t3tools/shared/mcpApp";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as McpWebhookTransport from "../../mcp/McpWebhookTransport.ts";
import { openZipArchive } from "../../zipArchive.ts";
import { pluginError } from "./pluginStore.ts";

const MANIFEST_FILE = "manifest.json";
const HTML_FILE = "index.html";
const TOOLS_FILE = "tools.js";
const URL_MAX_REDIRECTS = 5;
const URL_TIMEOUT = "30 seconds";

/** A plugin's files as stored: the canonical manifest, the HTML, `tools.js` if any, and their revision. */
export interface PluginBundle {
  readonly manifest: FwaiPluginManifest;
  readonly manifestBytes: Uint8Array;
  readonly html: Uint8Array;
  /** Present exactly when the manifest declares `tools`. */
  readonly tools: Uint8Array | null;
  readonly revision: string;
}

const sortKeys = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(sortKeys)
    : typeof value === "object" && value !== null
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]),
        )
      : value;

export const canonicalJson = (value: unknown) => JSON.stringify(sortKeys(value));

/**
 * `sha256(canonical manifest + "\0" + index.html)` over the bytes as stored, and with `tools.js`
 * `sha256(manifest + "\0" + html + "\0" + hex sha256(tools.js))`. Canonical manifest JSON holds no
 * NUL byte and the 65-byte suffix is there iff that manifest declares tools, so no two splits meet;
 * a plugin without tools keeps the hash it always had.
 */
export const contentRevision = (
  manifestBytes: Uint8Array,
  html: Uint8Array,
  tools: Uint8Array | null = null,
) => {
  const hash = NodeCrypto.createHash("sha256")
    .update(manifestBytes)
    .update(new Uint8Array([0]))
    .update(html);
  if (tools !== null) hash.update(new Uint8Array([0])).update(sha256Hex(tools));
  return hash.digest("hex");
};

export const sha256Hex = (bytes: Uint8Array) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const utf8 = new TextDecoder("utf-8", { fatal: true });

const decodeManifest = Schema.decodeUnknownEffect(FwaiPluginManifest);
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const sameDomains = (left: unknown, right: unknown) => canonicalJson(left) === canonicalJson(right);

/** Validates a manifest and the HTML it names, and stores the manifest in canonical form. */
export const makeBundle = Effect.fn("FwaiPluginFiles.makeBundle")(function* (
  manifestText: string,
  html: Uint8Array,
  tools: Uint8Array | null = null,
) {
  if (html.byteLength > FWAI_PLUGIN_MAX_HTML_BYTES) {
    return yield* pluginError("too_large", "index.html is larger than 5 MiB.");
  }
  if (tools !== null && tools.byteLength > FWAI_PLUGIN_MAX_TOOLS_JS_BYTES) {
    return yield* pluginError("too_large", "tools.js is larger than 256 KiB.");
  }
  const raw = decodeJson(manifestText);
  if (Option.isNone(raw))
    return yield* pluginError("invalid_manifest", "manifest.json is not JSON.");
  const decoded = yield* decodeManifest(raw.value).pipe(
    Effect.mapError((cause) => pluginError("invalid_manifest", cause.message)),
  );
  // The same rule as MCP apps: only origins with a scheme, so a policy cannot be widened.
  const csp = decoded.csp === undefined ? undefined : readMcpAppCsp(decoded.csp);
  if (decoded.csp !== undefined && !sameDomains(csp ?? {}, decoded.csp)) {
    return yield* pluginError(
      "invalid_manifest",
      "csp lists only origins with a scheme, such as https://api.example.com.",
    );
  }
  if (decoded.toolDomains !== undefined && decoded.tools === undefined) {
    return yield* pluginError("invalid_manifest", "toolDomains is only for a plugin with tools.");
  }
  if ((decoded.tools === undefined) !== (tools === null)) {
    return yield* pluginError(
      "invalid_manifest",
      decoded.tools === undefined
        ? "The package has tools.js, but manifest.json declares no tools."
        : "manifest.json declares tools, but the package has no tools.js.",
    );
  }
  if (tools !== null) {
    yield* Effect.try({
      try: () => utf8.decode(tools),
      catch: () => pluginError("invalid_manifest", "tools.js is not UTF-8 text."),
    });
  }
  const manifest: FwaiPluginManifest = {
    ...decoded,
    permissions: [...new Set(decoded.permissions)].sort(),
  };
  const manifestBytes = new TextEncoder().encode(canonicalJson(manifest));
  return {
    manifest,
    manifestBytes,
    html,
    tools,
    revision: contentRevision(manifestBytes, html, tools),
  } satisfies PluginBundle;
});

/**
 * Reads a stored revision's files once; the caller hashes these same bytes. `tools.js` must be a
 * regular file within its size, never a link; whether the manifest declares it is in the hash.
 */
export const readStoredFiles = Effect.fn("FwaiPluginFiles.readStored")(function* (
  directory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const toolsPath = path.join(directory, TOOLS_FILE);
  const readTools = Effect.gen(function* () {
    const info = yield* fs.lstat(toolsPath).pipe(
      Effect.asSome,
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone),
    );
    if (Option.isNone(info)) return null;
    if (info.value.type !== "File" || Number(info.value.size) > FWAI_PLUGIN_MAX_TOOLS_JS_BYTES) {
      return yield* pluginError("integrity_error", "The plugin's tools.js is not a plain file.");
    }
    return yield* fs.readFile(toolsPath);
  });
  const [manifestBytes, html, tools] = yield* Effect.all([
    fs.readFile(path.join(directory, MANIFEST_FILE)),
    fs.readFile(path.join(directory, HTML_FILE)),
    readTools,
  ]);
  return { manifestBytes, html, tools };
});

/** Re-validates a stored revision and checks it still hashes to `revision`. */
export const readStoredBundle = Effect.fn("FwaiPluginFiles.readStoredBundle")(function* (
  directory: string,
  revision: string,
) {
  const files = yield* readStoredFiles(directory).pipe(
    Effect.mapError(() => pluginError("integrity_error", "The plugin's files are missing.")),
  );
  if (contentRevision(files.manifestBytes, files.html, files.tools) !== revision) {
    return yield* pluginError("integrity_error", "The plugin's files changed on disk.");
  }
  const bundle = yield* makeBundle(
    new TextDecoder().decode(files.manifestBytes),
    files.html,
    files.tools,
  );
  if (bundle.revision !== revision) {
    return yield* pluginError("integrity_error", "The plugin's manifest is not in stored form.");
  }
  return bundle;
});

export const writeBundle = Effect.fn("FwaiPluginFiles.writeBundle")(function* (
  directory: string,
  bundle: PluginBundle,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
  yield* fs.writeFile(path.join(directory, MANIFEST_FILE), bundle.manifestBytes, { mode: 0o600 });
  yield* fs.writeFile(path.join(directory, HTML_FILE), bundle.html, { mode: 0o600 });
  if (bundle.tools !== null) {
    yield* fs.writeFile(path.join(directory, TOOLS_FILE), bundle.tools, { mode: 0o600 });
  }
});

const isUnsafeName = (name: string) =>
  name.length === 0 ||
  name.startsWith("/") ||
  name.includes("\\") ||
  name.includes("\0") ||
  /^[a-zA-Z]:/.test(name) ||
  name.split("/").some((segment) => segment === "..");

const readEntry = Effect.fn("FwaiPluginFiles.readEntry")(function* <E, R>(
  open: Effect.Effect<NodeStream.Readable, E, R>,
  limit: number,
) {
  const readable = yield* open;
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  yield* EffectNodeStream.fromReadable<Uint8Array, ReturnType<typeof pluginError>>({
    evaluate: () => readable,
    onError: () => pluginError("invalid_source", "The archive could not be read."),
  }).pipe(
    Stream.runForEach((chunk) => {
      size += chunk.byteLength;
      if (size > limit) return Effect.fail(pluginError("too_large", "The archive is too large."));
      chunks.push(chunk);
      return Effect.void;
    }),
  );
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}, Effect.scoped);

/**
 * A plugin archive: at most 32 regular files and 10 MiB unpacked, no absolute or `..` names and
 * no links; `manifest.json`, `index.html` and an optional `tools.js` at the root or under one
 * top-level folder.
 */
export const readZipBundle = Effect.fn("FwaiPluginFiles.readZipBundle")(function* (
  zipPath: string,
) {
  const archive = yield* openZipArchive(zipPath, (detail) => pluginError("invalid_source", detail));
  if (archive.entryCount > FWAI_PLUGIN_MAX_ZIP_ENTRIES) {
    return yield* pluginError("invalid_source", "The archive has more than 32 entries.");
  }
  const files = new Map<string, Effect.Success<typeof archive.next> & object>();
  let unpacked = 0;
  for (;;) {
    const entry = yield* archive.next;
    if (!entry) break;
    const unixType = (entry.externalFileAttributes >>> 16) & 0o170000;
    const isDirectory = entry.fileName.endsWith("/");
    if (
      isUnsafeName(entry.fileName) ||
      (unixType !== 0 && unixType !== (isDirectory ? 0o040000 : 0o100000)) ||
      (entry.generalPurposeBitFlag & 1) !== 0 ||
      ![0, 8].includes(entry.compressionMethod)
    ) {
      return yield* pluginError(
        "invalid_source",
        "The archive holds a link, an encrypted entry or an unsafe path.",
      );
    }
    if (isDirectory) continue;
    unpacked += entry.uncompressedSize;
    if (unpacked > FWAI_PLUGIN_MAX_ZIP_BYTES) {
      return yield* pluginError("too_large", "The archive unpacks to more than 10 MiB.");
    }
    files.set(entry.fileName, entry);
  }
  const tops = new Set([...files.keys()].map((name) => name.split("/")[0]!));
  const prefix = files.has(MANIFEST_FILE) || tops.size !== 1 ? "" : `${[...tops][0]}/`;
  const manifestEntry = files.get(`${prefix}${MANIFEST_FILE}`);
  const htmlEntry = files.get(`${prefix}${HTML_FILE}`);
  if (manifestEntry === undefined || htmlEntry === undefined) {
    return yield* pluginError(
      "invalid_source",
      "The archive needs manifest.json and index.html at its root or in one folder.",
    );
  }
  const toolsEntry = files.get(`${prefix}${TOOLS_FILE}`);
  const manifestBytes = yield* readEntry(archive.streamEntry(manifestEntry), 64 * 1024);
  const html = yield* readEntry(archive.streamEntry(htmlEntry), FWAI_PLUGIN_MAX_HTML_BYTES);
  const tools =
    toolsEntry === undefined
      ? null
      : yield* readEntry(archive.streamEntry(toolsEntry), FWAI_PLUGIN_MAX_TOOLS_JS_BYTES);
  return yield* makeBundle(new TextDecoder().decode(manifestBytes), html, tools);
}, Effect.scoped);

/** A folder on this computer; its files must be regular files, not links. `tools.js` is optional. */
export const readLocalBundle = Effect.fn("FwaiPluginFiles.readLocalBundle")(function* (
  directory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!path.isAbsolute(directory)) {
    return yield* pluginError("invalid_source", "A local plugin is named by its absolute folder.");
  }
  const read = Effect.fn("FwaiPluginFiles.readLocalFile")(
    function* (name: string, limit: number) {
      const filePath = path.join(directory, name);
      const real = yield* fs.realPath(filePath);
      const info = yield* fs.stat(filePath);
      if (real !== path.join(yield* fs.realPath(directory), name) || info.type !== "File") {
        return yield* pluginError("invalid_source", `${name} must be a regular file.`);
      }
      if (Number(info.size) > limit)
        return yield* pluginError("too_large", `${name} is too large.`);
      return yield* fs.readFile(filePath);
    },
    (effect, name) =>
      effect.pipe(
        Effect.catchTags({
          PlatformError: () =>
            Effect.fail(
              pluginError("invalid_source", `${name} could not be read from that folder.`),
            ),
        }),
      ),
  );
  const manifestBytes = yield* read(MANIFEST_FILE, 64 * 1024);
  const html = yield* read(HTML_FILE, FWAI_PLUGIN_MAX_HTML_BYTES);
  const hasTools = yield* fs.lstat(path.join(directory, TOOLS_FILE)).pipe(
    Effect.as(true),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
    Effect.mapError(() => pluginError("invalid_source", `${TOOLS_FILE} could not be read.`)),
  );
  const tools = hasTools ? yield* read(TOOLS_FILE, FWAI_PLUGIN_MAX_TOOLS_JS_BYTES) : null;
  return yield* makeBundle(new TextDecoder().decode(manifestBytes), html, tools);
});

/**
 * Downloads an HTTPS archive. Every hop, the first URL and each redirect, is checked for a public
 * address before it is requested, and the client checks again as it connects (DNS rebinding).
 */
export const downloadZip = Effect.fn("FwaiPluginFiles.downloadZip")(function* (
  url: string,
  destination: string,
  transport: ReturnType<typeof McpWebhookTransport.make> = McpWebhookTransport.make([]),
) {
  const fs = yield* FileSystem.FileSystem;
  const download = Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    let current = URL.canParse(url) ? new URL(url) : null;
    for (let hop = 0; hop <= URL_MAX_REDIRECTS; hop += 1) {
      if (
        current === null ||
        current.protocol !== "https:" ||
        current.username ||
        current.password
      ) {
        return yield* pluginError("forbidden_source", "Plugins download only from https:// URLs.");
      }
      yield* transport
        .check(current)
        .pipe(Effect.mapError((cause) => pluginError("forbidden_source", cause.message)));
      const response = yield* client
        .execute(HttpClientRequest.get(current.href))
        .pipe(Effect.mapError(() => pluginError("fetch_failed", "The download failed.")));
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers["location"];
        current =
          location !== undefined && URL.canParse(location, current.href)
            ? new URL(location, current.href)
            : null;
        continue;
      }
      if (response.status !== 200) {
        return yield* pluginError("fetch_failed", `The download answered ${response.status}.`);
      }
      let size = 0;
      yield* response.stream.pipe(
        Stream.mapError(() => pluginError("fetch_failed", "The download failed.")),
        Stream.tap((chunk) => {
          size += chunk.byteLength;
          return size > FWAI_PLUGIN_MAX_ZIP_BYTES
            ? Effect.fail(pluginError("too_large", "The archive is larger than 10 MiB."))
            : Effect.void;
        }),
        Stream.run(fs.sink(destination, { flag: "wx", mode: 0o600 })),
        Effect.mapError((cause) =>
          cause._tag === "FwaiPluginError"
            ? cause
            : pluginError("fetch_failed", "The download failed."),
        ),
      );
      return;
    }
    return yield* pluginError("fetch_failed", "The download redirected too many times.");
  });
  yield* download.pipe(
    Effect.provide(transport.layerClient),
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: URL_TIMEOUT,
      orElse: () =>
        Effect.fail(pluginError("fetch_failed", "The download took longer than 30 seconds.")),
    }),
  );
});
