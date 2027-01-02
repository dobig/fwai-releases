# Plugins

Plugins (Labs) are small single-page apps that open from the sidebar of the desktop and web apps: a task list, a dashboard of your threads, a form that starts an agent. Each one runs in a sandbox with no network, and can reach your threads, a text model or its own stored data only through the permissions you approve. Agents can read and update a plugin's data, so a plugin is also a shared screen between you and your agents.

## Turn plugins on

Turn on **Settings → Labs → Plugins** for the environment that will host them (or set `"fwaiPluginsEnabled": true` in `~/.fwai/userdata/settings.json` on a headless server). Turning it off hides every plugin on that environment and keeps their data for when you turn it back on.

## Have an agent build one

Ask an agent in any thread, in any project and with any provider, for example: "Make me a pomodoro timer plugin that remembers today's sessions." The agent reads fwai's plugin guide, writes the plugin and submits it to you. It does not install anything itself.

To have your agents use a plugin directly, say so: "Make a todo plugin so you can note my todos." The agent then gives the plugin tools of its own.

The plugin then waits in **Settings → Plugins**, marked **Waiting for review**. Open **Review** to see:

- **Permissions**: what it may do, with a warning for anything that reads your threads or uses your model quota.
- **Tools for your sessions**: each tool it gives your sessions, with its full description, every argument, and whether it only reads or can change data. Once approved, your sessions use them without asking.
- **Network**: every outside domain it may contact or load from, and the ones its tools connect to. Most plugins need none.
- **Shown to your session agents**: the notes it gives agents about its data.

Choose **Install** to approve it (**Approve update** for a new version). It turns on and appears in the sidebar and the command palette. If it does not work as you expected, tell the agent what you see; it submits a fixed version for you to review again.

When an agent changes a plugin, the new version waits in the same place (**Update … waiting**) while the current one keeps running. The review marks permissions, tools and tool domains the update adds as **New** and tools it changes as **Changed**, lists the tools it removes, says when the tools' code changed, shows the agent notes before and after, lists the stored data keys it adds, removes or changes, and shows stored data the new version no longer accepts, which you can keep or delete.

## Use a plugin's tools

Once you approve a plugin with tools, every session on that environment can use them from your next message on, in the thread where you asked for it and in new ones, with any provider: "note down: send the test build tomorrow" adds the task, and an open plugin page shows it at once. Sessions use the tools without asking you each time, also while the page is closed, from your phone and in scheduled tasks. A tool that can change data does not run in plan mode. The timeline shows each call as the plugin's name and the tool's title.

Tools are only for your own threads: group chat AIs, other accounts' runs on a shared thread and a colleague's request to fwai Bot do not get them, and neither does work a linked environment started below full access. Turning the plugin off, or Labs → Plugins, takes its tools away at once.

## What a plugin may do

| Permission         | Lets the plugin                                                                   |
| ------------------ | --------------------------------------------------------------------------------- |
| `environment:read` | Read the environment's name and its project names.                                |
| `threads:read`     | Read your threads' titles and messages, and open a thread when you click.         |
| `threads:write`    | Start a thread or send a message when you click, after you confirm the full text. |
| `model:generate`   | Generate text with the environment's text generation model while it is on screen. |
| `storage:kv`       | Keep its own data on the environment, which agents can read and change too.       |

A plugin with `threads:read` and a network domain can send what it reads to that domain; approve that combination only for a plugin and domain you trust.

## Manage plugins

In **Settings → Plugins**:

- The switch next to a plugin turns it off or on. Its data stays.
- The tool count next to a plugin lists the tools you approved.
- **Discard the waiting update** in its menu drops a version you do not want.
- **Uninstall** removes it and deletes its data on that environment.

Hide a plugin from the sidebar on one device in **Settings → Navigation**.

## On your phone

The fwai app shows your plugins as tabs in the bottom bar. You can also manage them there:

- Turn plugins on for an environment in **Settings → Labs → Plugins**.
- When an agent submits a plugin in a thread, a card above the message box opens its review, with the same contents as on the desktop. The card goes once you approve or discard that version, or when the agent submits a newer one.
- **Settings → Plugins** lists your plugins by environment and shows how many wait for review. **Review** opens a waiting version, the switch turns a plugin on or off, and **…** discards a waiting version or uninstalls the plugin.

The phone cannot install a plugin from a file or a link.

## Write one yourself

A plugin is a folder with two files: `manifest.json` and `index.html`, the whole app in one file (at most 5 MiB), and optionally a third, `tools.js`, with tools for your sessions. Install it from **Settings → Plugins**: **From a folder…** (desktop, on its own environment), **From a .zip file…** (the two files at the archive's root or in one folder) or **From a URL…** (an `https://` link to such a .zip).

```json
{
  "id": "todo",
  "name": "Todo",
  "version": "1.0.0",
  "entry": "index.html",
  "icon": "checklist",
  "permissions": ["storage:kv"],
  "agentGuide": "Key \"todos\" holds the list: an array of { id, text, done }.",
  "kvSchema": { "todos": { "type": "array" } }
}
```

- `id` (lower-case letters, digits and hyphens) names the plugin; installing the same id again updates it, so raise `version` each time.
- `permissions` from the table above. `csp` lists outside origins, such as `{ "connectDomains": ["https://api.example.com"] }` for requests and `resourceDomains` for scripts, styles, images and fonts.
- `agentGuide` tells agents what the data means. `kvSchema` names every key the plugin stores, with a JSON Schema for its value; values that do not match are refused.

The page talks to fwai through `window.fwai`; every call returns a promise and a refused call rejects with an error that has a `code`:

- `fwai.getContext()` and `fwai.onThemeChange(listener)`: the plugin's id, the platform, the locale and the current theme (`appearance` and CSS variables such as `--background` and `--foreground`).
- `fwai.storage.get(key)`, `.list()`, `.set(key, value, { expectedRevision })`, `.delete(key, { expectedRevision })` and `.subscribe(listener)`: the plugin's data. Pass the revision you read so a write made meanwhile, by another window or an agent, fails with `kv_conflict` instead of being overwritten.
- `fwai.threads.list()`, `.getMessages({ threadId })`, `.subscribe(listener)`, `.create({ projectId, prompt })`, `.sendMessage({ threadId, text })`, `fwai.navigation.openThread({ threadId })`, `fwai.environment.getInfo()` and `fwai.model.generate({ prompt })`, each with its permission.

The sandbox has no `localStorage`, cookies, popups, `alert`, form submission or page navigation, and no `eval`.

### Tools

`tools.js` is one JavaScript module with no imports, at most 256 KiB, that exports an async function for each tool `manifest.tools` declares:

```json
"tools": [
  {
    "name": "add_todo",
    "title": "Add a task",
    "description": "Adds a task. Use it whenever the user asks you to note something to do.",
    "inputSchema": {
      "type": "object",
      "required": ["text"],
      "properties": { "text": { "type": "string", "maxLength": 200 } }
    }
  },
  {
    "name": "list_todos",
    "description": "Lists the open tasks.",
    "inputSchema": { "type": "object" },
    "readOnly": true
  }
]
```

```js
export async function add_todo(args, fwai) {
  const todo = { id: fwai.randomId(), text: args.text, done: false };
  await fwai.storage.update("todos", (todos) => [...(todos ?? []), todo]);
  return { added: todo };
}

export async function list_todos(args, fwai) {
  const entry = await fwai.storage.get("todos");
  return (entry === null ? [] : entry.value).filter((todo) => !todo.done);
}
```

- `name` is lower-case letters, digits and underscores; `description` tells agents what the tool is for; `inputSchema` is a JSON Schema of type `object` for its arguments. `readOnly: true` marks a tool that only reads: fwai then refuses it any write and any request other than GET and HEAD.
- A tool gets the arguments and `fwai`: `fwai.storage` (`get`, `list`, `set`, `delete`, and `update(key, fn)`, which retries on a conflicting write), `fwai.fetch(url, { method, headers, body })` for the `https` origins listed in `toolDomains`, `fwai.randomId()`, `fwai.now()` and `fwai.log(text)`. It returns text or JSON; a thrown error is the tool's error.
- Tools run on the environment in an isolated engine with no timers, files, processes, threads or model, for at most 30 seconds, with a result of at most 32 KiB.

Ask any agent for "the fwai plugin guide" for the full reference, with every method's parameters, limits and error codes, and a complete example.
