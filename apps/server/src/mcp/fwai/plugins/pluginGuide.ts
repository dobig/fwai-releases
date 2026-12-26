// fwai: the plugin development guide `fwai_plugins` returns for `guide`. It ships with the server,
// so an agent in any project, on any provider, reads the API of the version it is talking to;
// pluginGuide.test.ts checks it against the bridge, the permissions, the icons and the manifest.
import {
  FWAI_PLUGIN_MAX_HTML_BYTES,
  FWAI_PLUGIN_MAX_KV_KEY_BYTES,
  FWAI_PLUGIN_MAX_KV_KEYS,
  FWAI_PLUGIN_MAX_KV_SCHEMA_BYTES,
  FWAI_PLUGIN_MAX_KV_SCHEMA_KEYS,
  FWAI_PLUGIN_MAX_KV_TOTAL_BYTES,
  FWAI_PLUGIN_MAX_KV_VALUE_BYTES,
  FWAI_PLUGIN_MAX_MODEL_PROMPT_BYTES,
  FWAI_PLUGIN_MAX_MODEL_SCHEMA_BYTES,
  FWAI_PLUGIN_MAX_MODEL_SYSTEM_BYTES,
  FWAI_PLUGIN_MAX_MODEL_TEXT_BYTES,
  FwaiPluginIconId,
  type FwaiPluginManifest,
} from "@t3tools/contracts";

import { MODEL_LIMITS } from "../../../fwai/plugins/FwaiPluginBridgeService.ts";

const kib = (bytes: number) =>
  bytes >= 1024 * 1024 ? `${bytes / (1024 * 1024)} MiB` : `${bytes / 1024} KiB`;

export const PLUGIN_GUIDE_EXAMPLE_MANIFEST = {
  id: "todo",
  name: "Todo",
  version: "1.0.0",
  description: "A shared task list you and your agents keep.",
  icon: "checklist",
  entry: "index.html",
  permissions: ["storage:kv"],
  agentGuide:
    'Key "todos" holds the whole list, oldest first: an array of { id, text, done }. To add a task, append { id: a new unique string, text, done: false }; to finish one, set its done to true; to remove one, drop it from the array. Always write the whole array back with the revision you read.',
  kvSchema: {
    todos: {
      type: "array",
      maxItems: 200,
      items: {
        type: "object",
        required: ["id", "text", "done"],
        additionalProperties: false,
        properties: {
          id: { type: "string", minLength: 1, maxLength: 64 },
          text: { type: "string", minLength: 1, maxLength: 200 },
          done: { type: "boolean" },
        },
      },
    },
  },
} as const satisfies FwaiPluginManifest;

export const PLUGIN_GUIDE_EXAMPLE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Todo</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; padding: 16px; font: 14px/1.5 var(--font-sans, system-ui, sans-serif);
    background: var(--background, Canvas); color: var(--foreground, CanvasText); }
  main { max-width: 560px; margin: 0 auto; }
  form { display: flex; gap: 8px; margin-bottom: 12px; }
  input[type="text"] { flex: 1; min-width: 0; padding: 8px 10px; font: inherit; color: inherit;
    background: var(--card, Canvas); border: 1px solid var(--border, GrayText); border-radius: 8px; }
  button { min-height: 36px; padding: 0 12px; font: inherit; border: 0; border-radius: 8px; cursor: pointer;
    background: var(--primary, ButtonFace); color: var(--primary-foreground, ButtonText); }
  ul { list-style: none; margin: 0; padding: 0; }
  li { display: flex; align-items: center; gap: 8px; padding: 6px 0;
    border-bottom: 1px solid var(--border, GrayText); }
  li span { flex: 1; overflow-wrap: anywhere; }
  li.done span { text-decoration: line-through; color: var(--muted-foreground, GrayText); }
  li button { background: transparent; color: var(--muted-foreground, GrayText); }
  #status { min-height: 1.5em; color: var(--destructive, red); }
</style>
</head>
<body>
<main>
  <form id="add">
    <input id="text" type="text" placeholder="New task" maxlength="200" autocomplete="off">
    <button type="submit">Add</button>
  </form>
  <ul id="list"></ul>
  <p id="status" role="status"></p>
</main>
<script>
const KEY = "todos";
let todos = [];
let revision = 0;
const notice = document.getElementById("status");

function applyTheme(theme) {
  const root = document.documentElement;
  root.style.colorScheme = theme.appearance;
  for (const [name, value] of Object.entries(theme.variables)) root.style.setProperty(name, value);
}

function render() {
  document.getElementById("list").replaceChildren(...todos.map((todo) => {
    const item = document.createElement("li");
    if (todo.done) item.className = "done";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = todo.done;
    box.setAttribute("aria-label", "Done");
    box.addEventListener("change", () =>
      update((all) => all.map((t) => (t.id === todo.id ? { ...t, done: box.checked } : t))));
    const text = document.createElement("span");
    text.textContent = todo.text;
    const remove = document.createElement("button");
    remove.textContent = "Delete";
    remove.addEventListener("click", () => update((all) => all.filter((t) => t.id !== todo.id)));
    item.append(box, text, remove);
    return item;
  }));
}

function show(entry) {
  todos = entry ? entry.value : [];
  revision = entry ? entry.revision : 0;
  render();
}

// Compare-and-set: on kv_conflict someone else wrote first, so read again and redo the change.
async function update(change) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const next = change(todos);
    try {
      const written = await fwai.storage.set(KEY, next, { expectedRevision: revision });
      todos = next;
      revision = written.revision;
      render();
      notice.textContent = "";
      return;
    } catch (error) {
      if (error.code !== "kv_conflict") {
        notice.textContent = error.message;
        return;
      }
      show(await fwai.storage.get(KEY));
    }
  }
  notice.textContent = "Could not save; try again.";
}

document.getElementById("add").addEventListener("submit", (event) => {
  event.preventDefault();
  const input = document.getElementById("text");
  const text = input.value.trim();
  if (text === "") return;
  input.value = "";
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  update((all) => [...all, { id, text, done: false }]);
});

async function start() {
  applyTheme((await fwai.getContext()).theme);
  await fwai.onThemeChange(applyTheme);
  // Subscribe first, then read: a change made between the two is not lost.
  await fwai.storage.subscribe((change) => {
    if (change.key !== KEY || change.revision < revision) return;
    if (change.deleted) show(null);
    else if (change.entry) show(change.entry);
  });
  show(await fwai.storage.get(KEY));
}

start().catch((error) => { notice.textContent = error.message; });
</script>
</body>
</html>
`;

export const FWAI_PLUGIN_GUIDE = `# Building a fwai plugin

A plugin is a small single-page web app the user opens from the sidebar of their fwai clients (desktop and web; it must also work at phone width). It runs in a sandboxed frame with no network by default, and talks to fwai only through the window.fwai API below, limited to the permissions the user approved. A plugin is exactly two files:

- manifest.json: who it is, what it may do, and the shape of the data it stores.
- index.html: the whole app in one file (inline CSS and JS), at most ${kib(FWAI_PLUGIN_MAX_HTML_BYTES)}. No other files: images go in as data: URLs or inline SVG.

## Workflow

1. Plan the smallest plugin that does what the user asked: which data it keeps, which permissions it needs. Ask only what you cannot decide yourself.
2. Write manifest.json and index.html. Start from the example at the end.
3. Call this tool with action "create_or_update", passing "manifest" (the manifest as a JSON object) and "indexHtml" (the file as a string). The server validates both; an "invalid_manifest" or "too_large" error says what to fix. Fix it and call again.
4. A valid call only stages the plugin. Tell the user it is waiting for them in Settings → Plugins (Review), where they see its permissions, network domains and agentGuide before they install it. Nothing runs until they approve; once approved it is on and in the sidebar.
5. You cannot see the page. Ask the user to open it and tell you what is wrong, then fix and stage again.

Updating: call create_or_update with the same id and a higher version. The new revision waits for approval while the version in use keeps running. The review shows permissions the update adds (marked New), the agentGuide before and after, kvSchema keys added, removed or changed, and stored keys the new kvSchema no longer accepts, which the user either keeps or deletes. So keep data compatible: add optional properties instead of renaming keys or tightening types. Read the current plugin with "get" first (its manifest; you cannot read its index.html back, so keep your source or rewrite it whole). You may update any plugin, but "set_enabled" and "remove" work only on plugins an agent created.

## manifest.json

~~~json
{
  "id": "todo",
  "name": "Todo",
  "version": "1.0.0",
  "description": "A shared task list you and your agents keep.",
  "icon": "checklist",
  "entry": "index.html",
  "permissions": ["storage:kv"],
  "agentGuide": "What each key holds and how to change it.",
  "kvSchema": { "todos": { "type": "array", "items": { "type": "string" } } }
}
~~~

- id (required): lower-case letters, digits and hyphens, starting with a letter or digit, at most 63 characters. It names the plugin for good: the same id updates it.
- name (required): 1 to 40 characters, shown in the sidebar.
- version (required): 1 to 32 characters; raise it on every update.
- entry (required): always "index.html".
- permissions (required): the list below; [] is fine. Ask only for what the page calls.
- description: at most 280 characters, shown at review.
- icon: the sidebar icon, one of: ${FwaiPluginIconId.literals.join(", ")}. Default "puzzle".
- csp: outside origins the page may reach (see Sandbox). Leave it out for no network.
- agentGuide: at most 2000 characters, for agents that later read or change the plugin's data through this tool: what each key means, how to add or change an item, which values are allowed. The user sees it at review.
- kvSchema: the exact keys the plugin stores, each with a JSON Schema for its value; at most ${FWAI_PLUGIN_MAX_KV_SCHEMA_KEYS} keys and ${kib(FWAI_PLUGIN_MAX_KV_SCHEMA_BYTES)}. See Data.

## Permissions

Each permission is listed to the user at review with a plain description. Every method needs its permission at call time, checked again by the server; a missing one fails "permission_denied".

- environment:read: environment.getInfo, the environment's name and its project names and ids. The user sees "Read this environment's name and project names".
- threads:read: threads.list, threads.getMessages, threads.subscribe and navigation.openThread: thread titles and every message's text. The user sees "Read your threads and their messages, and open a thread", plus a warning that it can pass what it reads to any domain it can reach. Combined with connectDomains this is the riskiest grant; avoid it unless the plugin is about threads.
- threads:write: threads.create and threads.sendMessage. Each call opens a confirmation showing the full text; it starts only from the user's click or key press in the plugin. The user sees "Start threads and send messages, after you confirm each one".
- model:generate: model.generate, text from the environment's text generation model, on the user's quota. The user sees "Generate text with this environment's model" and a quota warning, and with threads:read a warning that thread text can reach the model's provider.
- storage:kv: storage.get, storage.list, storage.set, storage.delete and storage.subscribe, the plugin's own key-value store on the environment, which agents can also read and write through this tool. The user sees "Keep its own data on this environment". Needed for anything the plugin must remember.

getContext and onThemeChange need no permission.

## window.fwai API

window.fwai is injected before your scripts run; call it from any script. Every method returns a Promise; a refused call rejects with an Error that has a string "code" and a "message".

~~~ts
interface Fwai {
  getContext(): Promise<{
    pluginId: string; version: string; environmentId: string;
    platform: "desktop" | "web" | "mobile";
    theme: Theme;
    locale: string; // BCP 47, e.g. "en-US"
  }>;
  // Called on every theme change; resolves to an unsubscribe function.
  onThemeChange(listener: (theme: Theme) => void): Promise<() => void>;
  environment: {
    getInfo(): Promise<{ environmentId: string; label: string; projects: { id: string; name: string }[] }>; // environment:read
  };
  threads: {
    // limit 1-100, default 50; newest first.
    list(options?: { projectId?: string; limit?: number }): Promise<{ threads: ThreadEntry[] }>; // threads:read
    // The latest messages, limit 1-100, default 50.
    getMessages(options: { threadId: string; limit?: number }): Promise<{ messages: { role: "user" | "assistant"; text: string; createdAt?: string }[] }>; // threads:read
    subscribe(listener: (change: { threadId: string; removed: boolean; thread?: ThreadEntry }) => void): Promise<() => void>; // threads:read
    // Click or key press only; the user confirms the full text first.
    create(options: { projectId: string; prompt: string }): Promise<{ threadId: string }>; // threads:write
    sendMessage(options: { threadId: string; text: string }): Promise<{ threadId: string }>; // threads:write
  };
  navigation: {
    openThread(options: { threadId: string }): Promise<{}>; // threads:read, click or key press only
  };
  model: {
    // Only while the plugin is on screen. With jsonSchema, structured is the parsed reply.
    generate(options: { prompt: string; system?: string; jsonSchema?: object }): Promise<{ text: string; structured?: unknown }>; // model:generate
  };
  storage: { // storage:kv
    get(key: string): Promise<KvEntry | null>;
    list(options?: { prefix?: string }): Promise<{ entries: KvEntry[] }>;
    set(key: string, value: unknown, options?: { expectedRevision?: number }): Promise<{ revision: number }>;
    delete(key: string, options?: { expectedRevision?: number }): Promise<{ revision: number }>;
    // Every set and delete, by the page, other open copies of it, or an agent.
    subscribe(listener: (change: { key: string; revision: number; deleted: boolean; entry?: KvEntry }) => void): Promise<() => void>;
  };
}
interface Theme { appearance: "light" | "dark"; variables: Record<string, string> } // CSS custom properties
interface ThreadEntry { id: string; projectId: string; title: string; updatedAt?: string }
interface KvEntry {
  key: string; value: unknown; revision: number;
  updatedAt: string; updatedBy: "plugin" | "agent";
  schemaValid: boolean; // false when the value no longer matches the kvSchema
}
~~~

Limits: threads.create and threads.sendMessage text at most ${kib(FWAI_PLUGIN_MAX_MODEL_PROMPT_BYTES)}. model.generate: prompt at most ${kib(FWAI_PLUGIN_MAX_MODEL_PROMPT_BYTES)}, system ${kib(FWAI_PLUGIN_MAX_MODEL_SYSTEM_BYTES)}, jsonSchema ${kib(FWAI_PLUGIN_MAX_MODEL_SCHEMA_BYTES)} (the same JSON Schema subset as kvSchema), reply ${kib(FWAI_PLUGIN_MAX_MODEL_TEXT_BYTES)}, ${MODEL_LIMITS.timeout} per call, ${MODEL_LIMITS.pluginConcurrent} at a time and ${MODEL_LIMITS.pluginPerMinute} a minute per plugin. Show progress while it runs and never call it in a loop or on a timer.

Click-only calls: threads.create, threads.sendMessage and navigation.openThread fail "user_activation_required" unless they run straight from the user's click or key press in the plugin. Call them first thing in the event handler, before any other await.

Error codes:
- permission_denied: the permission was not approved.
- invalid_params: a missing or malformed argument; the message says which.
- unknown_method: no such method.
- not_found: no such thread or project.
- user_activation_required: a click-only call without a click.
- confirm_busy: another confirmation is open. declined: the user said no.
- not_visible: model.generate while the plugin is hidden.
- rate_limited, model_failed, unsupported: model.generate could not run; tell the user, do not retry at once.
- kv_conflict: the key changed since the expectedRevision you passed.
- kv_schema: the key is not in kvSchema, or the value does not match its schema or is not JSON.
- kv_quota: a key or value is too large, or the store is full.
- disabled, integrity_error, unavailable: the plugin is off or broken, the environment is unreachable, or the request failed. Show the message.

## Data

storage:kv keeps JSON values under string keys on the environment, shared by every open copy of the plugin and by agents. Limits: ${FWAI_PLUGIN_MAX_KV_KEYS} keys, a key 1 to ${FWAI_PLUGIN_MAX_KV_KEY_BYTES} bytes, a value at most ${kib(FWAI_PLUGIN_MAX_KV_VALUE_BYTES)}, ${kib(FWAI_PLUGIN_MAX_KV_TOTAL_BYTES)} in all.

- Declare kvSchema. With it, only the listed keys can be written (exact names, not patterns), and every value must match its schema, so neither the page nor an agent can store a bad shape. Keep a collection in one key as an array (e.g. "todos"), or use a fixed set of keys.
- Schemas use only these keywords: type (object, array, string, number, integer, boolean, null), description (at most 500 characters), properties, required, additionalProperties (true or false), items, enum, const, minLength, maxLength, minimum, maximum, minItems, maxItems, anyOf, oneOf (1 to 8 branches). No pattern, format, $ref or defaults. At most 8 levels deep, 256 nodes, 64 properties or enum values.
- Write agentGuide for an agent that never saw your code: what each key holds, how to add, change and remove an item, what values mean.
- Revisions: every write gets a new revision (a sequence number for the whole plugin); a key that does not exist is revision 0. Always pass expectedRevision, the revision you last read for that key (0 to create it). A set or delete without it overwrites blindly. On "kv_conflict", read the key again, redo the change on the current value and write again; never overwrite with what you had.
- Subscribe first, then read: call storage.subscribe, then storage.get or storage.list, so a change made in between still reaches you. A change for a key you have at a newer revision is stale; ignore it.
- Data stays when the plugin is turned off or Labs → Plugins is switched off, and is deleted when it is uninstalled.

## Sandbox

The page runs in an opaque-origin sandbox (allow-scripts allow-forms) under a Content-Security-Policy:

- No network by default: fetch, XMLHttpRequest, WebSocket and EventSource to any origin fail. To reach a service, list its origin in csp.connectDomains, as in "csp": { "connectDomains": ["https://api.example.com"] }. Each list holds at most 32 origins with a scheme and no path, such as "https://api.example.com" or "https://*.example.com". Leave out a list you do not use; an empty list is rejected. The user sees every domain at review, so prefer inlining code over loading it, and pin any external script to an exact version.
- Scripts and styles: inline, or from origins in csp.resourceDomains. Not from data: or blob: URLs, and no Web Workers.
- Images and media: inline, data: and blob: URLs, or csp.resourceDomains. Fonts: data: URLs or csp.resourceDomains.
- Iframes: blob: URLs, or origins in csp.frameDomains.
- No eval, new Function or string timers (no 'unsafe-eval'); pick libraries that do not need them.
- No localStorage, sessionStorage, IndexedDB or cookies (reads return empty): keep state in storage:kv.
- No popups, new windows, target="_blank" links, alert, confirm or prompt: build dialogs in the page.
- Form submission and page navigation are blocked or lose the bridge: handle forms with event.preventDefault() and keep one page; never set location or follow links.
- No downloads, clipboard, camera, microphone or geolocation.

## Interface

- Fit the frame: it fills the plugin page, from about 320px wide on phones to a wide desktop. Use fluid widths, no horizontal scrolling, touch targets at least 32px.
- Follow the theme: apply getContext().theme and every onThemeChange theme by setting each variables entry as a CSS custom property on the root element and color-scheme to appearance. Then use var(--background), var(--foreground), var(--muted), var(--muted-foreground), var(--card), var(--border), var(--primary), var(--primary-foreground), var(--accent), var(--destructive), var(--radius), var(--font-sans), var(--font-mono), with fallbacks such as var(--background, Canvas).
- Render data with textContent and createElement, never innerHTML, insertAdjacentHTML or document.write with stored or thread data: agents and other writers put text there too.
- Keep the plugin's own copy short. Show an empty state, errors from rejected calls, and progress for slow calls.

## Example: Todo (storage:kv)

manifest:

~~~json
${JSON.stringify(PLUGIN_GUIDE_EXAMPLE_MANIFEST, null, 2)}
~~~

index.html:

~~~html
${PLUGIN_GUIDE_EXAMPLE_HTML}~~~

## Before you stage

- permissions lists only what the page calls; csp lists only origins it reaches.
- Every stored key is in kvSchema, and agentGuide explains each one.
- Every write passes expectedRevision and handles kv_conflict; the page subscribes before it reads.
- No innerHTML with data; it works at phone width and in light and dark.
- On an update: the same id, a higher version, and data the old version wrote still matches.
`;
