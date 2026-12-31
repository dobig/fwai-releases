# Install fwai

fwai runs coding agents on your computer (or server) and lets you control them from the desktop app, web app, or mobile app. Install fwai on the machine where your agents will run first.

## Requirements

You need at least one installed, authenticated coding agent (provider) before starting a thread. You can launch fwai first and set up providers from the [Welcome page](./welcome-page.md) or **Settings → Providers**.

## Command line

Install the `fwai` command to `~/.local/bin`:

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/dobig/fwai-releases/prod/scripts/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/dobig/fwai-releases/prod/scripts/install.ps1 | iex
```

If your shell reports `command not found` afterwards, `~/.local/bin` is not on your `PATH` yet; the installer prints the line to add. Set `T3CODE_VERSION=<ver>` to pin a version. Archives are available for macOS on Apple silicon, Linux (x64, arm64), and Windows (x64, arm64). Linux hosts need glibc and `libatomic1`.

| Task                          | Command                                                                   |
| ----------------------------- | ------------------------------------------------------------------------- |
| Start server and open web app | `fwai` (or `fwai ./my-project`)                                           |
| Start server without browser  | `fwai serve`                                                              |
| Set up remote access          | `fwai up` ([Remote access](./remote-access.md))                           |
| Run in the background         | `fwai service install` ([Background service](./background-service.md))    |
| Update                        | `fwai update`                                                             |
| Reclaim database space        | `fwai doctor` ([Details](./background-service.md#reclaim-database-space)) |
| Uninstall                     | `fwai uninstall`                                                          |

If `fwai` reports a server is already running, connect with `fwai pair` or pass a separate `--base-dir`. Run `fwai --help` for all commands.

### Intel Macs

There is no standalone `fwai` binary for Intel Macs—use the desktop app, or build a server from source with `vp`, which provides the Node version it needs ([Install Vite+](https://viteplus.dev/guide/)):

```bash
git clone -b prod https://github.com/dobig/fwai-releases
cd fwai-releases && vp i && vp run build:desktop
node apps/server/dist/bin.mjs
```

`fwai update` and the background service do not apply to a server run this way; update it with `git pull` and a rebuild.

## Desktop app

Download the desktop app from [GitHub Releases](https://github.com/dobig/fwai-releases/releases/latest):

| Platform              | Download           |
| --------------------- | ------------------ |
| macOS, Apple silicon  | `fwai-*-arm64.dmg` |
| macOS, Intel          | `fwai-*-x64.dmg`   |
| Linux, x64 or arm64   | `.AppImage`        |
| Windows, x64 or arm64 | `.exe`             |

On Linux, make the AppImage executable and run it directly (`chmod +x ./fwai-*.AppImage && ./fwai-*.AppImage`). Extracted copies cannot update themselves: if you extracted the app, point your shortcut to the original AppImage.

The Windows installer is not signed, so Windows SmartScreen may warn before it runs. Choose **More info**, then **Run anyway**.

On Linux, the desktop app keeps your sign-in and connections in the system keyring and never stores them in plain text. Minimal desktops (for example XFCE without GNOME components) may not have one: install `gnome-keyring` (or KWallet), sign out of the desktop session and back in, then restart fwai. Without a keyring you have to sign in again on every launch and cannot add environments.

### The `fwai` command

The desktop app bundles `fwai` and sets it up on first launch (manage anytime under **Settings → About → fwai command**). Use **Add to PATH** if needed, then open a new terminal.

- **Open a folder in the running desktop app**: Run `fwai app` (or `fwai app ../my-project`) from a terminal, or drag folders from your file manager onto the desktop sidebar.

### Windows Subsystem for Linux

Select a WSL distro in **Settings → Sharing & access** to run agents and projects inside WSL (install provider CLIs inside that distro). fwai manages its own server runtime inside WSL automatically.

## Mobile app

The mobile app is not yet available in the App Store or Google Play.

## Providers

Open **Settings → Providers** (web or desktop), select the environment, and enable the providers you use. Installation and sign-in always happen on the **environment's machine**.

| Provider         | Install and authenticate                                                                                                                | Guide                                     |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| **Codex**        | **Set up** on the Welcome page installs [Codex CLI](https://developers.openai.com/codex/cli) and signs in, or run `codex login`.        | [Codex](./providers-codex.md)             |
| **Claude**       | **Set up** on the Welcome page installs [Claude Code](https://claude.com/product/claude-code) and signs in, or run `claude auth login`. | [Claude](./providers-claude.md)           |
| **Antigravity**  | **Set up** on the Welcome page installs Google's CLI (or the managed runtime) and signs in with Google.                                 | [Antigravity](./providers-antigravity.md) |
| **Kiro**         | Install [Kiro CLI](https://kiro.dev/docs/cli/) and run `kiro-cli login`.                                                                | [Kiro](./providers-kiro.md)               |
| **fx**           | Install [fx](https://fx.sh) and run `fx login`.                                                                                         | [fx](./providers-fx.md)                   |
| **ACP Registry** | Add GitHub Copilot and other agents in **Settings → Providers → Add provider → Show more**.                                             | [ACP](./providers-acp.md)                 |

- **Binary path**: If a CLI isn't on the server's `PATH` (common with version managers), set **Binary path** in the provider's settings.
- **Updates**: Click **Update now** on outdated provider cards (supports Homebrew, mise `latest`, npm/pnpm/Yarn/Bun/Volta/Vite+, a CLI installed in a project folder's `node_modules`, or the CLI's own updater; update Nix, Chocolatey, or pinned mise installs manually). A project install is updated by that project's package manager in its folder, stays in the same dependency section, and goes back to the previous version if the update fails.
- **Multiple instances**: Add extra provider instances for separate accounts, API keys, or custom endpoints (mark secret env vars as sensitive).

### Provider check timeouts

If a working CLI times out during fwai's readiness check, increase its probe deadline (in milliseconds) in the server's environment (or systemd override / `service.env`) and restart:

```bash
T3CODE_CODEX_PROBE_TIMEOUT_MS=60000 T3CODE_CLAUDE_PROBE_TIMEOUT_MS=60000 fwai serve
```

| Provider     | Environment variable                   |
| ------------ | -------------------------------------- |
| Codex        | `T3CODE_CODEX_PROBE_TIMEOUT_MS`        |
| Claude       | `T3CODE_CLAUDE_PROBE_TIMEOUT_MS`       |
| Antigravity  | `T3CODE_ANTIGRAVITY_PROBE_TIMEOUT_MS`  |
| Kiro         | `T3CODE_KIRO_PROBE_TIMEOUT_MS`         |
| fx           | `T3CODE_FX_PROBE_TIMEOUT_MS`           |
| ACP Registry | `T3CODE_ACP_REGISTRY_PROBE_TIMEOUT_MS` |

## Next steps

- [User guide index](./README.md): overview of how fwai works.
- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): control when agents ask before acting.
- [Remote access](./remote-access.md): connect from another device.
- [Updating fwai](./updating.md): keep apps, servers, and providers up to date.
