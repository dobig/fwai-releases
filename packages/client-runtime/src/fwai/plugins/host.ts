// fwai: the host side of a plugin frame's `window.fwai`, shared by desktop, web and phone. It
// answers each request only for the permissions the owner approved (the server checks again),
// asks the owner before every thread write with its full text, and generates text only while the
// plugin is on screen. Platforms supply the transport, the dialogs and the RPC calls.
import {
  type FwaiPluginBridgeReadOp,
  type FwaiPluginBridgeReadResult,
  type FwaiPluginBridgeWriteOp,
  type FwaiPluginBridgeWriteResult,
  FwaiPluginBridgeReadOp as ReadOpSchema,
  FwaiPluginBridgeWriteOp as WriteOpSchema,
  FwaiPluginModelGenerateInput,
  type FwaiPluginModelGenerateResult,
  type FwaiPluginPermission,
} from "@t3tools/contracts";
import {
  FWAI_PLUGIN_METHOD_PREFIX,
  FWAI_PLUGIN_METHODS,
  FWAI_PLUGIN_NOTIFICATIONS,
  type FwaiPluginMethod,
} from "@t3tools/shared/fwaiPluginBridge";
import * as Schema from "effect/Schema";

import type { FwaiPluginKvChange, FwaiPluginThreadChange } from "./pluginState.ts";

export type FwaiPluginPlatform = "desktop" | "web" | "mobile";

export interface FwaiPluginHostContext {
  readonly theme: {
    readonly appearance: "light" | "dark";
    readonly variables: Readonly<Record<string, string>>;
  };
  readonly locale: string;
}

/** What the owner confirms: everything the write sends, word for word. */
export type FwaiPluginWriteRequest =
  | {
      readonly _tag: "threads.create";
      readonly pluginName: string;
      readonly projectName: string;
      readonly text: string;
    }
  | {
      readonly _tag: "threads.sendMessage";
      readonly pluginName: string;
      readonly threadTitle: string;
      readonly text: string;
    };

export type FwaiPluginHostErrorCode =
  | "permission_denied"
  | "invalid_params"
  | "unknown_method"
  | "user_activation_required"
  | "confirm_busy"
  | "declined"
  | "not_visible"
  | "not_found"
  | "unavailable"
  | (string & {});

/** Sent to the plugin as `{ code, message }`; plugin-facing text stays English, like an API's. */
export class FwaiPluginHostRefusal extends Schema.TaggedError<FwaiPluginHostRefusal>()(
  "FwaiPluginHostRefusal",
  { code: Schema.String, message: Schema.String },
) {}

const isRefusal = Schema.is(FwaiPluginHostRefusal);
const refuse = (code: FwaiPluginHostErrorCode, message: string) =>
  new FwaiPluginHostRefusal({ code, message });

export interface FwaiPluginHostOptions {
  readonly plugin: {
    readonly pluginId: string;
    readonly environmentId: string;
    readonly name: string;
    readonly version: string;
  };
  readonly platform: FwaiPluginPlatform;
  readonly post: (message: unknown) => void;
  readonly context: () => FwaiPluginHostContext;
  /** The permissions approved for the revision on screen, read on every call. */
  readonly permissions: () => ReadonlyArray<FwaiPluginPermission>;
  readonly isVisible: () => boolean;
  /** Any dialog of the host's, so plugin confirmations never stack on another question. */
  readonly isConfirmDialogActive: () => boolean;
  /**
   * True to send, false when declined, undefined when no dialog can be shown. `signal` aborts when
   * the plugin is closed: the dialog then closes as declined.
   */
  readonly confirmWrite: (
    request: FwaiPluginWriteRequest,
    signal: AbortSignal,
  ) => Promise<boolean | undefined>;
  readonly read: (op: FwaiPluginBridgeReadOp) => Promise<FwaiPluginBridgeReadResult>;
  readonly write: (op: FwaiPluginBridgeWriteOp) => Promise<FwaiPluginBridgeWriteResult>;
  readonly generate: (input: {
    readonly system?: string;
    readonly prompt: string;
    readonly jsonSchema?: Record<string, unknown>;
  }) => Promise<FwaiPluginModelGenerateResult>;
  /** The environment's projects, by id and name only. */
  readonly projects: () => ReadonlyArray<{ readonly id: string; readonly name: string }>;
  /**
   * The title of a thread `threads.list` would list in this environment, or null when there is no
   * such thread. The client's shell is partial, so a thread it lacks is looked up on the server.
   */
  readonly threadTitle: (threadId: string) => Promise<string | null>;
  readonly openThread: (threadId: string) => void;
}

export interface FwaiPluginHost {
  /**
   * A message from the frame; `userActivation` says the owner just interacted with it. Settles
   * once the reply is posted.
   */
  readonly receive: (data: unknown, meta: { readonly userActivation: boolean }) => Promise<void>;
  readonly notifyThemeChanged: () => void;
  readonly applyKvChanges: (changes: ReadonlyArray<FwaiPluginKvChange>) => void;
  readonly applyThreadChanges: (changes: ReadonlyArray<FwaiPluginThreadChange>) => void;
  readonly dispose: () => void;
}

const METHODS: ReadonlySet<string> = new Set(FWAI_PLUGIN_METHODS);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const decodeRead = Schema.decodeUnknownSync(ReadOpSchema);
const decodeWrite = Schema.decodeUnknownSync(WriteOpSchema);
const decodeGenerate = Schema.decodeUnknownSync(FwaiPluginModelGenerateInput);

const PERMISSION: Partial<Record<FwaiPluginMethod, FwaiPluginPermission>> = {
  "environment.getInfo": "environment:read",
  "threads.list": "threads:read",
  "threads.getMessages": "threads:read",
  "threads.subscribe": "threads:read",
  "navigation.openThread": "threads:read",
  "threads.create": "threads:write",
  "threads.sendMessage": "threads:write",
  "model.generate": "model:generate",
  "storage.get": "storage:kv",
  "storage.set": "storage:kv",
  "storage.delete": "storage:kv",
  "storage.list": "storage:kv",
  "storage.subscribe": "storage:kv",
};

const MAX_LIST = 100;

function invalid(message: string): never {
  throw refuse("invalid_params", message);
}

const optionalLimit = (value: unknown) => {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_LIST) {
    invalid(`limit is a whole number from 1 to ${MAX_LIST}.`);
  }
  return value;
};

const requireString = (params: Record<string, unknown>, name: string) => {
  const value = params[name];
  if (typeof value !== "string" || value === "") invalid(`${name} must be a non-empty string.`);
  return value;
};

/** Plugin-side code reads `code` and `message`; server failures keep their own code. */
function refusalOf(cause: unknown): { readonly code: string; readonly message: string } {
  if (isRefusal(cause)) return { code: cause.code, message: cause.message };
  if (isRecord(cause) && cause._tag === "FwaiPluginError" && typeof cause.code === "string") {
    return { code: cause.code, message: String(cause.message) };
  }
  if (cause instanceof Error && cause.message.trim() !== "") {
    return { code: "unavailable", message: cause.message };
  }
  // oxlint-disable-next-line t3code/no-untranslated-copy -- plugin-facing API error
  return { code: "unavailable", message: "The request failed." };
}

export function makeFwaiPluginHost(options: FwaiPluginHostOptions): FwaiPluginHost {
  let disposed = false;
  const closed = new AbortController();
  let confirming = false;
  let storageSubscribed = false;
  let threadsSubscribed = false;

  const has = (permission: FwaiPluginPermission) => options.permissions().includes(permission);
  const notify = (method: string, params: unknown) => {
    if (!disposed) options.post({ jsonrpc: "2.0", method, params });
  };

  const confirmed = async (request: FwaiPluginWriteRequest, userActivation: boolean) => {
    if (!userActivation) {
      throw refuse(
        "user_activation_required",
        "Thread writes start only from a click or key press in the plugin.",
      );
    }
    if (confirming || options.isConfirmDialogActive()) {
      throw refuse("confirm_busy", "Another confirmation is already open.");
    }
    confirming = true;
    try {
      const answer = await options.confirmWrite(request, closed.signal);
      if (answer === undefined) {
        throw refuse("unavailable", "No confirmation can be shown here.");
      }
      if (!answer) throw refuse("declined", "Declined by the user.");
    } finally {
      confirming = false;
    }
    if (disposed) throw refuse("unavailable", "The plugin was closed.");
  };

  const handle = async (
    method: FwaiPluginMethod,
    params: Record<string, unknown>,
    userActivation: boolean,
  ): Promise<unknown> => {
    const permission = PERMISSION[method];
    if (permission !== undefined && !has(permission)) {
      throw refuse("permission_denied", `This plugin was not given the ${permission} permission.`);
    }
    const { plugin } = options;
    switch (method) {
      case "getContext": {
        const context = options.context();
        return {
          pluginId: plugin.pluginId,
          version: plugin.version,
          environmentId: plugin.environmentId,
          platform: options.platform,
          theme: context.theme,
          locale: context.locale,
        };
      }
      case "environment.getInfo": {
        const info = await options.read(decodeRead({ _tag: "environment.getInfo" }));
        if (info._tag !== "environment.getInfo") throw refuse("unavailable", "");
        return {
          environmentId: info.id,
          label: info.name,
          projects: options.projects().map((project) => ({ id: project.id, name: project.name })),
        };
      }
      case "threads.list": {
        const limit = optionalLimit(params.limit);
        const projectId = params.projectId;
        if (projectId !== undefined && typeof projectId !== "string") {
          invalid("projectId must be a string.");
        }
        // The server lists every project; one project's page is cut from a full page.
        const listed = await options.read(
          decodeRead({
            _tag: "threads.list",
            limit: projectId === undefined ? limit : MAX_LIST,
          }),
        );
        if (listed._tag !== "threads.list") throw refuse("unavailable", "");
        const threads =
          projectId === undefined
            ? listed.threads
            : listed.threads.filter((thread) => thread.projectId === projectId);
        return { threads: limit === undefined ? threads : threads.slice(0, limit) };
      }
      case "threads.getMessages": {
        const read = await options.read(
          decodeRead({
            _tag: "threads.getMessages",
            threadId: requireString(params, "threadId"),
            limit: optionalLimit(params.limit),
          }),
        );
        if (read._tag !== "threads.getMessages") throw refuse("unavailable", "");
        return { messages: read.messages };
      }
      case "threads.subscribe":
        threadsSubscribed = true;
        return {};
      case "navigation.openThread": {
        const threadId = requireString(params, "threadId");
        if (!userActivation) {
          throw refuse(
            "user_activation_required",
            "Threads open only from a click or key press in the plugin.",
          );
        }
        if ((await options.threadTitle(threadId)) === null) {
          throw refuse("not_found", "No such thread in this environment.");
        }
        options.openThread(threadId);
        return {};
      }
      case "threads.create": {
        const op = decodeWrite({
          _tag: "threads.create",
          projectId: requireString(params, "projectId"),
          message: requireString(params, "prompt"),
        });
        if (op._tag !== "threads.create") return invalid("Unexpected operation.");
        const project = options.projects().find((entry) => entry.id === op.projectId);
        if (project === undefined) {
          throw refuse("not_found", "No such project in this environment.");
        }
        await confirmed(
          {
            _tag: "threads.create",
            pluginName: plugin.name,
            projectName: project.name,
            text: op.message,
          },
          userActivation,
        );
        const created = await options.write(op);
        return created._tag === "threads.create" ? { threadId: created.threadId } : {};
      }
      case "threads.sendMessage": {
        const op = decodeWrite({
          _tag: "threads.sendMessage",
          threadId: requireString(params, "threadId"),
          text: requireString(params, "text"),
        });
        if (op._tag !== "threads.sendMessage") return invalid("Unexpected operation.");
        const threadTitle = await options.threadTitle(op.threadId);
        if (threadTitle === null) {
          throw refuse("not_found", "No such thread in this environment.");
        }
        await confirmed(
          { _tag: "threads.sendMessage", pluginName: plugin.name, threadTitle, text: op.text },
          userActivation,
        );
        const sent = await options.write(op);
        return sent._tag === "threads.sendMessage" ? { threadId: sent.threadId } : {};
      }
      case "model.generate": {
        if (!options.isVisible()) {
          throw refuse("not_visible", "Text is generated only while the plugin is on screen.");
        }
        const input = decodeGenerate({
          pluginId: plugin.pluginId,
          prompt: params.prompt,
          ...(params.system === undefined ? {} : { system: params.system }),
          ...(params.jsonSchema === undefined ? {} : { jsonSchema: params.jsonSchema }),
        });
        const result = await options.generate({
          prompt: input.prompt,
          ...(input.system === undefined ? {} : { system: input.system }),
          ...(input.jsonSchema === undefined ? {} : { jsonSchema: input.jsonSchema }),
        });
        return {
          text: result.text,
          ...(result.json === undefined ? {} : { structured: result.json }),
        };
      }
      case "storage.get": {
        const read = await options.read(
          decodeRead({ _tag: "storage.get", key: requireString(params, "key") }),
        );
        if (read._tag !== "storage.get") throw refuse("unavailable", "");
        return read.entry;
      }
      case "storage.list": {
        const prefix = params.prefix;
        if (prefix !== undefined && typeof prefix !== "string") invalid("prefix must be a string.");
        const read = await options.read(decodeRead({ _tag: "storage.list" }));
        if (read._tag !== "storage.list") throw refuse("unavailable", "");
        return {
          entries:
            prefix === undefined
              ? read.entries
              : read.entries.filter((entry) => entry.key.startsWith(prefix)),
        };
      }
      case "storage.set": {
        if (!Object.hasOwn(params, "value")) invalid("value is required.");
        const written = await options.write(
          decodeWrite({
            _tag: "storage.set",
            key: requireString(params, "key"),
            value: params.value,
            ...(params.expectedRevision === undefined
              ? {}
              : { expectedRevision: params.expectedRevision }),
          }),
        );
        return { revision: "revision" in written ? written.revision : null };
      }
      case "storage.delete": {
        const deleted = await options.write(
          decodeWrite({
            _tag: "storage.delete",
            key: requireString(params, "key"),
            ...(params.expectedRevision === undefined
              ? {}
              : { expectedRevision: params.expectedRevision }),
          }),
        );
        return { revision: "revision" in deleted ? deleted.revision : null };
      }
      case "storage.subscribe":
        storageSubscribed = true;
        return {};
    }
  };

  const receive: FwaiPluginHost["receive"] = (data, meta) => {
    if (disposed || !isRecord(data) || data.jsonrpc !== "2.0") return Promise.resolve();
    const { id, method } = data;
    if (typeof id !== "string" && typeof id !== "number") return Promise.resolve();
    const reply = (body: { result: unknown } | { error: { code: string; message: string } }) => {
      if (!disposed) options.post({ jsonrpc: "2.0", id, ...body });
    };
    const name =
      typeof method === "string" && method.startsWith(FWAI_PLUGIN_METHOD_PREFIX)
        ? method.slice(FWAI_PLUGIN_METHOD_PREFIX.length)
        : "";
    if (!METHODS.has(name)) {
      // oxlint-disable-next-line t3code/no-untranslated-copy -- plugin-facing API error
      reply({ error: { code: "unknown_method", message: `Unknown method ${String(method)}.` } });
      return Promise.resolve();
    }
    const params = data.params === undefined ? {} : data.params;
    if (!isRecord(params)) {
      // oxlint-disable-next-line t3code/no-untranslated-copy -- plugin-facing API error
      reply({ error: { code: "invalid_params", message: "params must be an object." } });
      return Promise.resolve();
    }
    return handle(name as FwaiPluginMethod, params, meta.userActivation).then(
      (result) => reply({ result: result ?? null }),
      (cause: unknown) => {
        if (Schema.isSchemaError(cause)) {
          reply({ error: { code: "invalid_params", message: cause.message } });
          return;
        }
        reply({ error: refusalOf(cause) });
      },
    );
  };

  return {
    receive,
    notifyThemeChanged: () => {
      const context = options.context();
      notify(FWAI_PLUGIN_NOTIFICATIONS.theme, {
        theme: context.theme.appearance,
        styles: { variables: context.theme.variables },
      });
    },
    applyKvChanges: (changes) => {
      if (!storageSubscribed || !has("storage:kv")) return;
      for (const change of changes) {
        notify(FWAI_PLUGIN_NOTIFICATIONS.storage, {
          key: change.key,
          revision: change.revision,
          deleted: change.deleted,
          ...(change.entry === undefined ? {} : { entry: change.entry }),
        });
      }
    },
    applyThreadChanges: (changes) => {
      if (!threadsSubscribed || !has("threads:read")) return;
      for (const change of changes) notify(FWAI_PLUGIN_NOTIFICATIONS.threads, change);
    },
    dispose: () => {
      disposed = true;
      closed.abort();
    },
  };
}
