# MCP servers and skills

fwai can add MCP servers to the agent sessions on an environment and hide skills from its
agents. Add, edit and remove servers in **Settings → Tools**, or ask an agent to add one: it asks you
for any key in a private card. Either way, a value marked **Secret** goes to fwai's secret store,
never into settings.json. You can also edit the environment's `<fwai-home>/userdata/settings.json`
(`~/.fwai/userdata/settings.json` by default) yourself. fwai reads the file as soon as it's saved.
Agent sessions get the change when they next start.

**Found in your agents** in Settings → Tools lists the servers Claude, Codex, Kiro and Antigravity
load from their own config files on that environment. **Add** copies one into fwai's list,
so every agent gets it. `${NAME}` references come along; keys and other values written into the
agent's config don't, so the form asks for them again. fwai never changes those files. A server that
signs in with OAuth needs signing in again in fwai.

If the file isn't valid JSON or holds a value fwai can't read, fwai runs on default settings
until the file is fixed. The server log says what it couldn't read.

On web and desktop, **Settings → Tools** is listed only in [professional mode](./README.md#general-and-professional-mode).

## MCP servers

Servers go under `mcpServers`, keyed by name. A name starts with a lowercase letter and uses only
lowercase letters, digits, `-` and `_`, up to 48 characters. Otherwise the JSON from a server's docs
works as written. Never put a key or token in this file. Name an environment variable instead, as
`${NAME}`, `${NAME:-default}` or `${env:NAME}`:

```json
{
  "mcpServers": {
    "playwright": { "command": "npx", "args": ["@playwright/mcp@latest"] },
    "github": {
      "url": "https://api.githubcopilot.com/mcp/",
      "headers": { "Authorization": "Bearer ${GITHUB_TOKEN}" }
    }
  }
}
```

fwai fills in variables when an agent session starts, from the environment fwai runs in. On
macOS and Linux it also reads them from your login shell, so an `export` in your shell profile works
for the desktop app too. A server that names a variable that isn't set is left out of the session,
and the server log says which variable.

A key an agent saved shows in the file as an empty value with `"valueRedacted": true`. Leave that
line as it is to keep the key. Keys are stored under the server's name, so after renaming a server,
ask an agent to set its keys again. fwai reads a value you write as written: a key typed into the
file reaches the server as written. Header values and OAuth client secrets show hidden in the app,
and the next settings save moves them to the secret store.

Set `"enabled": false` on a server to switch it off without removing it. The names `fwai-code` and
`fwai-code-direct` are taken by fwai's own servers.

With **Settings → Labs → MCP gateway** on, fwai signs in to servers that use OAuth itself, and every
agent that gets your servers reaches them through fwai, which keeps the sign-in out of the agent's
config. Settings → Tools shows only while the gateway is on for some environment.

These servers come on top of the ones each agent loads from its own config, which fwai never
edits. Claude, Codex and the ACP agents (such as Kiro and Antigravity) get
them. An ACP agent that doesn't support URL servers gets only the command ones, plus the servers
fwai signed in to through the MCP gateway.

## Skills

`"disabledSkills": ["grill-me"]` hides those skills from agents on the environment. Use each skill's
exact name. Only Claude and Codex apply it; other agents have no way to hide one skill, so they
can still use it.

## Per project

Ask an agent to add a server for one project only, or to switch one off there. In the file,
`projectSettingsOverrides`, keyed by project id, changes these for one project:

```json
{
  "projectSettingsOverrides": {
    "<project id>": {
      "mcpServers": {
        "linear": { "enabled": false },
        "tracker": { "command": "tracker-mcp" }
      },
      "disabledSkills": { "grill-me": false, "prepare-pr": true }
    }
  }
}
```

A server with a command or URL is added to the project, replacing an environment server of the same
name. One with only `"enabled"` switches an environment server off or on for the project. Under
`disabledSkills`, `true` hides a skill in the project and `false` brings back one the environment
hides.
