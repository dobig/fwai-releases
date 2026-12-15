# CLI reference (`fwai`)

The `fwai` command runs and manages fwai servers, background services, remote access, threads, workflows, and diagnostics. Run `fwai --help` or `fwai <command> --help` for full flags.

See [Install fwai](./install.md#command-line) for installation.

## Running and connecting

| Command                      | Description                                                                                                                        |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `fwai [path]` / `fwai start` | Start a foreground server and open the web app (optionally in a project directory).                                                |
| `fwai serve`                 | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`).                       |
| `fwai app [path]`            | Open a directory as a project/thread in the running desktop app.                                                                   |
| `fwai up`                    | Interactive setup for remote access (fwai Connect and/or LAN) plus background service (`--connect`, `--lan`, `--no-lan`, `--yes`). |
| `fwai connect`               | Manage fwai Connect (`fwai connect`, `status`, `login`, `logout`, `link`, `unlink`).                                               |
| `fwai status`                | Show how other devices can reach this host (`--json`).                                                                             |
| `fwai pair`                  | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                                      |

## Background service and updates

| Command                 | Description                                                                                                                                         |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fwai service`          | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `fwai update [version]` | Update `fwai` and the service (`--allow-downgrade`, `--yes`).                                                                                       |
| `fwai install`          | Install this version as the `fwai` command. To install the background service, run `fwai service install`.                                          |
| `fwai uninstall`        | Remove the launcher, background service, and downloaded versions (keeps `~/.fwai/userdata` and `service.env`).                                      |

## Threads, projects, and workflows

| Command         | Description                                                                                                                                                                                                                  |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fwai thread`   | Script threads on the host (`start`, `send`, `show`, `configure`, `list`; supports `--wait`, `--json`, `--worktree`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-fwai-thread). |
| `fwai project`  | Manage projects on the host (e.g. `fwai project add <path> --track <folder>`).                                                                                                                                               |
| `fwai workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                                       |

## Auth, themes, and policy

| Command            | Description                                                                                                                                              |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fwai environment` | Name this environment on every device (`fwai environment name "Big Box"`, `--reset`).                                                                    |
| `fwai auth`        | Manage pairing codes, sessions, and fwai Connect device approvals (`pairing create`, `session list/revoke/issue`, `connect-device list/approve/revoke`). |
| `fwai theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                      |
| `fwai policy`      | Validate, inspect, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`).                |

## Diagnostics and maintenance

| Command              | Description                                                                                                |
| -------------------- | ---------------------------------------------------------------------------------------------------------- |
| `fwai doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`); names a settings file it cannot read. |
| `fwai browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser.   |
| `fwai trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                             |
