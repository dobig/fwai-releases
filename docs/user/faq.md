# FAQ

## Is fwai a harness?

No. A harness turns an LLM into an agent (tools, execution loop, and results)—like Claude Code's Agent SDK or Codex App Server. fwai drives those harnesses through one fast interface; it does not work without at least one installed agent.

Bring your own: Claude Code, Codex, Google Antigravity, Kiro, fx, or any [ACP agent](./providers-acp.md). See [Provider setup](./install.md#providers).

## Why use fwai instead of Claude Code or the Codex app?

- **Bring your own subscription**: Use Claude, Codex, and every other agent you already have installed in one place.
- **Remote-first**: Run `fwai up` on any box and drive it from anywhere.
- **Work together**: [Share threads](./thread-sharing.md) with your organization, [link threads](./linked-threads.md) across projects, and ask colleagues' [personal agents](./personal-agent.md).

## Can I use fwai with my Claude Code subscription?

Yes.

## Why is my Claude 5-hour limit draining so fast?

Claude in fwai drains your 5-hour limit at the same rate as Claude Code directly. If you still see it, [update fwai](./updating.md) on the machine running your agents.

## How do I use fwai remotely?

Your agents run wherever the fwai server runs (desktop, server, or VPS). Run `fwai up` on that machine and connect via fwai Connect, LAN, Tailscale, or [chat.fwaii.com](https://chat.fwaii.com). See [Remote access](./remote-access.md).

## How do I use fwai on my phone?

The mobile app is not yet available in the App Store or Google Play. Once installed, it connects to your computer with fwai Connect or a pairing link. The phone is a remote control—your host computer runs the agents and must stay on. See [Mobile app](./install.md#mobile-app) and [Remote access](./remote-access.md).

## Why does fwai Connect keep disconnecting?

Open **Settings → Environments**, select the machine, and choose **Details**—the first failed check identifies the cause. See [fwai Connect troubleshooting](./fwai-connect-troubleshooting.md). Tailscale also works great as a direct fallback.

## Will I get banned for using my subscription?

No. fwai stays within the TOS of Claude Code, Codex, Google Antigravity, and official ACP bindings.

## Can I add a bunch of accounts for one provider?

fwai intentionally does not include an automatic multi-account switcher to avoid risking provider TOS bans. Adding a separate work/personal account is supported ([Codex](./providers-codex.md#use-multiple-accounts), [Claude](./providers-claude.md#multiple-accounts-and-presets)). For larger pools managed externally (e.g. via [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)), fwai can display pooled limits under Usage ([Connect a hub](./usage.md#connect-a-cliproxyapi-hub)).

## Can I use an API key or OpenRouter instead of a subscription?

Yes. Add another provider instance in **Settings → Providers** with its own environment variables and endpoint (your subscription setup stays untouched). See [OpenRouter for Claude](./providers-claude.md#openrouter-and-local-routers) and [Providers](./install.md#providers).

## Does fwai support local models?

No. fwai focuses on frontier coding agents.

## Does my code go to fwai servers?

No. Code and prompts go directly from your machine to your chosen provider. With fwai Connect, traffic travels over a Cloudflare tunnel (`cloudflared` on your machine); fwai's relay coordinates the link without proxying your HTTP/WebSocket sessions.

fwai sends no product usage data by default. See [Product usage data](./telemetry.md).

## Worktrees are eating my disk. How do I clean them up?

Enable automatic cleanup or run **Delete now** in **Settings → Worktrees → Cleanup**. See [Storage cleanup](./project-settings.md#storage-cleanup).

## Is there voice input?

Yes—on-device speech on iOS, Android, and macOS 26+ desktop, or via a paired environment on web/desktop/mobile. See [Voice input](./voice-input.md).

## Does it work on Windows, Mac, and Linux?

Yes, all three (desktop app and CLI). Note: there is no standalone `fwai` binary for Intel Macs (use the desktop app there), and Windows users can also run agents inside WSL. See [Install](./install.md).

## Why is my provider not showing up?

Usually the provider CLI is not installed, not signed in, or not on the `PATH` of the **server machine** (especially with version managers). Authenticate on the server machine first (e.g. `codex login` or `claude auth login`) and set **Binary path** in **Settings → Providers** if needed.
