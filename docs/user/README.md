# fwai User Guide

Welcome to fwai. This guide explains how fwai works, what you need before starting, what to expect, and where to find documentation for every feature.

## How fwai works

fwai is a control plane for coding agents. It gives the coding agents already installed on your computer (or server) one fast, unified interface across **desktop**, **web** (`chat.fwaii.com` or local), and **mobile** (iOS and Android).

### Core concepts

- **Host (Environment) vs. Clients**: A fwai **server** runs on the machine that holds your code and provider CLIs (your laptop, desktop, workstation, or VPS). Your desktop app, browser, and phone are **clients** connected to one or more environments.
- **fwai is not a harness**: It drives the agent harnesses you already have—Claude Code, Codex, Google Antigravity, Kiro, fx, or any [ACP](./providers-acp.md) agent. You can switch providers or models mid-thread and even let one agent delegate tasks to another.
- **Projects**: A project points to a folder on an environment (a single Git repo, a [multi-repo folder](./multi-repo-projects.md), or a plain folder). You can also start scratch threads [without a project](./thread-sidebar.md#start-without-a-project).
- **Threads & Worktrees**: Each task gets its own **thread**. Run a thread in the project's main checkout, or choose **New worktree** to give it an isolated Git branch and working directory so multiple agents can work in parallel without stepping on each other.
- **Working together**: Share threads with your fwai organization, link threads so their agents hand work to each other, and ask a colleague's personal agent with `/ask`.
- **Permission modes**: Control per thread whether an agent asks before acting (**Supervised**), auto-approves file edits (**Auto-accept edits**), uses provider auto-review (**Auto**), or runs without prompts (**Full access**).

## General and professional mode

The web and desktop apps have two modes. The mobile apps have only one.

- **General mode** is where new users start. It opens on your [personal assistant](./personal-agent.md#without-professional-mode) while that is on, leads with chats that need no project, and leaves out developer features such as Git branches, terminals, thread details, pull requests, issues and usage. **Settings** lists fewer pages, and **Providers** is called **AI accounts** there.
- **Professional mode** shows everything these guides describe.

Switch with **Professional mode** in **Settings → General → Interface**, or **Enable professional mode** on the [Welcome page](./welcome-page.md). If you used fwai on a device or browser before it had modes, that device or browser starts in professional mode. Each keeps its own choice, and nothing you set up is lost when you switch.

## Prerequisites and expectations

- **Bring your own subscription or API keys**: You need at least **one installed, authenticated provider** on the host machine before starting a thread (Codex via ChatGPT and Google Antigravity can install and sign in directly from fwai).
- **Code stays on your machine**: Your code and prompts go directly from your host machine to your chosen provider—never through fwai servers.
- **Your host must stay awake**: Your phone and `chat.fwaii.com` are remote controls. If the host machine sleeps or shuts down, agents pause until it wakes. Use the [background service](./background-service.md) for always-on hosts.
- **Git is optional but unlocks the best features**: Branching, isolated worktrees, turn diffs, and one-click PRs require a Git repository (and a signed-in host CLI or token for PRs/issues).
- **No local-model focus**: fwai is designed for frontier coding agents (though OpenAI-compatible local endpoints like Ollama can be used for lightweight [text generation](./text-generation.md) like thread titles).
- **Device vs. server settings**: Appearance, keybinding preferences, and saved PR views live per device; provider configs, thread rules, worktree cleanup, and scheduled tasks live on each server environment (with per-project overrides).

## Quickstart

1. **Install fwai** on the machine where your agents will run ([Install fwai](./install.md)).
2. **Set up at least one agent** via the [Welcome page](./welcome-page.md) or **Settings → Providers** (for example, `claude auth login` or `codex login`).
3. **Open or clone a project** and start a thread ([Working with threads](./thread-sidebar.md)).
4. **Optional — connect your phone or another computer**: Run `fwai up` on the host or enable **fwai Connect** in **Settings → Sharing & access** ([Remote access](./remote-access.md)).

---

## Documentation index

### Getting started

- [Install fwai](./install.md) — Desktop app, `fwai` CLI, WSL, and provider setup.
- [Welcome page](./welcome-page.md) — First-run setup and importing existing Claude and Codex sessions.
- [FAQ](./faq.md) — Common questions on subscriptions, privacy, limits, and troubleshooting.

### Everyday workflow

- [Working with threads](./thread-sidebar.md) — Starting threads, scratch threads, pinning, settling, snoozing, archiving, and side chats.
- [Messages and context](./composer.md) — Composer formatting, attachments, queueing/steering, `@` threads/models, `#` PRs, `/goal`, stash, and rewind.
- [Permission modes](./permission-modes.md) — Supervised, Auto-accept edits, Auto, Full access, push-hook prompts, and provider differences.
- [Diffs and workspace files](./diffs.md) — Turn diffs, branch comparisons, commits view, file editor, and inline review comments.
- [Source control](./source-control.md) — GitHub, GitLab, Forgejo/Gitea, Bitbucket, Azure DevOps, GitCafe, Cursor Origin, Linear and Jira issues, PR review guides, stacks, and PR watching.
- [Activity log](./activity-log.md) — Inspecting tool calls, hiding work logs / Zen mode, and screen reader announcements.
- [Subagents and delegation](./subagents.md) — Parallel fwai-delegated and provider-native subagents.
- [Context in portable handoffs](./portable-handoffs.md) — How conversation context transfers across provider switches and forks.
- [Files in question answers](./question-attachments.md) — Attaching files and images when answering agent questions.
- [Choices in a reply](./reply-options.md) — <!-- fwai: --> Answering an agent's questions with buttons under each one.
- [Terminal](./terminal.md) — Integrated host terminals, scrollback limits, custom shells, and fish config.

### Workspace tools & media

- [Built-in browser](./browser.md) — Preview tabs, profiles, viewports, element picker, annotations, recordings, and agent browser access.
- [Import browser sessions](./browser-import.md) — Copying cookies from Chrome, Safari, Firefox, Zen, or Helium into the desktop preview browser.
- [Use fwai as your default browser](./default-browser.md) — Opening links and HTML files in fwai on macOS.
- [Devices](./devices.md) — Live iOS Simulators, Android Emulators, physical Android devices, SSH device hosts, and Simlock pools.
- [Visual replies and MCP apps](./html-renders.md) — Inline HTML charts/diagrams/mockups and interactive MCP Apps.
- [SnapShots](./snap-shot.md) — Desktop window capture with accessibility text attached to drafts.
- [Voice input](./voice-input.md) — On-device, environment, and cloud speech-to-text dictation and transcript cleanup.
- [Prompt links](./prompt-links.md) — Shareable prefilled draft links and thread links.

### Projects, automation & customization

- [Settings and project overrides](./project-settings.md) — Scope inheritance, pinning/archiving projects, worktree cleanup, scheduled tasks, and webhooks.
- [Project configuration (`t3.json`) and actions](./t3-json.md) — Checked-in repo config, setup/dev/settle scripts, and schema reference.
- [Projects with several repositories](./multi-repo-projects.md) — Multi-repo folders, external folders, submodules, and custom worktree layouts.
- [Workflows](./workflows.md) — Durable multi-stage TypeScript workflows (Labs) with schedules, webhooks, and approvals.
- [Text generation models](./text-generation.md) — Fast/cheap API models for titles, commits, PR descriptions, and voice cleanup.
- [MCP servers and skills](./tools.md) — Adding MCP servers to agent sessions and hiding skills, in `settings.json`.
- [Appearance and themes](./appearance.md) — Built-in themes, custom palettes/CSS, background images, LaTeX math, and environment themes.
- [Custom frontends on desktop](./custom-frontends.md) — Hot reload a worktree or use your own build with your existing environments.
- [Keybindings](./keybindings.md) — Shortcuts, `keybindings.json` syntax, `when` conditions, and hardware keyboards.
- [Keyboard focus](./keyboard-focus.md) — Full keyboard workspace navigation (`F6`, sidebar, and settings).

### Providers

- [Codex](./providers-codex.md) — ChatGPT sign-in, CLI/shadow-home multi-account, image generation, async questions, Daybreak.
- [Claude](./providers-claude.md) — Multi-account `CLAUDE_CONFIG_DIR`, idle compaction, skills, MCP OAuth, Claude in Chrome, OpenRouter.
- [Antigravity](./providers-antigravity.md) — Managed runtime, Google/Vertex sign-in methods, skills, and quotas.
- [Kiro](./providers-kiro.md) — Kiro CLI V3, custom agents, and permissions.
- [fx](./providers-fx.md) — fx backends, effort, skills, and permissions.
- [ACP providers](./providers-acp.md) — ACP Registry agents and local ACP commands.

### Remote, mobile & integrations

- [Remote access](./remote-access.md) — fwai Connect, LAN/Tailscale pairing, desktop SSH, multi-route failover, and load balancing.
- [fwai Connect troubleshooting](./fwai-connect-troubleshooting.md) — Diagnosing tunnel, port 7844, DNS, clock, and account errors.
- [Mobile notifications](./mobile-notifications.md) — Push alerts, iOS Live Activities/widgets, and Android Live Updates.
- [Guest links](./guest-links.md) — Sharing a live thread with a teammate in their browser (no account needed).
- [Sharing threads](./thread-sharing.md) — Sharing a thread with colleagues in your fwai organization or through an invite link.
- [Linked threads](./linked-threads.md) — Letting threads' agents assign work to each other and get replies back.
- [Copying a thread to another environment](./thread-copy.md) — Continuing a thread, and optionally its code changes, on another of your environments.
- [Personal agent](./personal-agent.md) — Answering colleagues' `/ask` requests with your approval.
- [AIs in group chats](./group-chat-ai.md) — Adding your thread to a group as an AI and telling it what it is for.
- [AI permissions and confirm cards](./ai-permissions.md) — What agents and group AIs may do, confirm cards, and answering a group AI's permission requests.
- [Secrets vault](./secrets-vault.md) — Saving passwords, tokens, and keys once for agents on this machine, optionally synced between your machines.
- [Outside agents](./outside-agents.md) — Connecting Claude Code, Codex, ChatGPT, or bots to fwai over MCP, plus `fwai thread` host scripting.

### Operations, monitoring & admin

- [Running fwai in the background](./background-service.md) — Background user service, `service.env`, Linux OOM protection, and `fwai doctor`.
- [Updating fwai](./updating.md) — Updating desktop, servers, providers, and restart continuation.
- [Usage and limits](./usage.md) — Token/cost tracking, custom model pricing, pooled subscription quotas, CLIProxyAPI hubs, and HTTP quota sources.
- [Maintenance, power, and diagnostics](./diagnostics.md) — Background activity profiles, keep awake, Diagnostics UI, and `fwai trace`.
- [CLI reference (`fwai`)](./cli.md) — Complete overview of `fwai` subcommands.
- [Product usage data and diagnostics](./telemetry.md) — Usage data (off by default), mobile diagnostics, and OTLP export.
- [Managed policy](./managed-policy.md) — Machine-wide enterprise configuration via JSON, macOS profiles, and Windows GPO/registry.
- [Open source licenses](./open-source-licenses.md) — Viewing third-party license notices in the app.
