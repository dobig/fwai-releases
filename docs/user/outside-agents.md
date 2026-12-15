# Outside agents

Connect external agents (Claude Code or Codex in your terminal, ChatGPT, or any OAuth-capable MCP client) to your fwai environment over MCP to read projects/threads, launch and message threads, and monitor events.

## Get the MCP URL

- Cloud assistants (like ChatGPT or a bot running in the cloud) must reach the environment from the internet, so use its **fwai Connect** address. A Tailscale address only works from your own tailnet.
- To copy the raw MCP endpoint (`https://<environment-address>/mcp`) of the machine you are on, use **MCP URL** in **Settings → Sharing & access**: it is the fwai Connect address when the tunnel is on, otherwise a `localhost` or `https://` address. For a saved remote environment, open its menu in **Settings → Environments → Copy MCP URL**. OAuth requires `https://` or `localhost` (plain `http://` LAN/Tailscale addresses cannot complete OAuth).

### CLI clients and ChatGPT

- **Claude Code**:
  ```sh
  claude mcp add --transport http fwai https://<environment-address>/mcp
  claude mcp login fwai  # add --no-browser on headless hosts
  ```
- **Codex**:
  ```sh
  codex mcp add fwai --url https://<environment-address>/mcp
  codex mcp login fwai  # add --no-browser on headless hosts
  ```
- **ChatGPT / other OAuth MCP clients**: Add a custom remote MCP server pointing to `https://<environment-address>/mcp` with **OAuth** authentication (no client ID or secret needed).

## Approve access and permissions

The first time an outside agent connects, approve its sign-in page (from a browser already signed in to the environment with permission to manage access, or with a one-time pairing code from **Settings → Sharing & access** / `fwai auth pairing create`).

- **Read only**: Inspect projects, threads, providers, and models.
- **Supervised → Full access**: Also launch, message, and stop threads up to the granted permission mode. Managing [workflow runs](./workflows.md) or using approval-skipping agent modes requires **Full access** (or your policy's maximum mode).
- Sign-ins last **30 days**; revoke anytime in **Settings → Sharing & access**.

## Available tools and limits

Tools that act as a running fwai thread (`delegate_task`, `create_threads`, `request_secret`, `html_render`, `preview_*`, `device_*`, `fwai_code_worktree_handoff`) only work for agents running **inside** fwai.

- Use `fwai_code_thread_launch` + `fwai_code_thread_wait` / `fwai_code_thread_read` to run and follow work.
- Pass `projectId` or `threadId` explicitly (or `allProjects: true` on `fwai_code_thread_list`).
- **MCP Events (`io.modelcontextprotocol/events`)**: Bots can poll, stream, or subscribe via HTTPS webhooks (up to 1-hour leases; latest 1,000 milestones buffered in memory) for turn, approval, guest, PR watch, and workflow events. For local webhook testing, set `T3CODE_MCP_WEBHOOK_ALLOWED_HOSTS=localhost,127.0.0.1` on the server.

## Host scripts (`fwai thread`)

On the server machine itself, drive threads directly without OAuth:

```sh
id=$(fwai thread start . "Find why the tests are slow")
fwai thread send "$id" "Now fix it" --wait
fwai thread show "$id"
fwai thread configure "$id" --provider codex --model gpt-5.5
fwai thread list
```

- Pass `--worktree <base-branch>`, `--title` / `--generate-title`, `--provider <id> --model <slug>`, `--option id=value` (e.g. `reasoningEffort=high` for Codex, `effort=high` for Claude), or `-` to read the prompt from stdin.
- `--wait` prints the reply and exits `1` on failure/stop or `2` when waiting for user input. Add `--json` for structured output including the thread ID.
- `fwai thread configure` prints a thread's provider and model. With `--provider` and `--model` (and `--option`), it saves them right away, as the `fwai_code_thread_configure` tool does. A running turn keeps its model, and the next turn uses the new one. A running turn blocks a provider change.
- `fwai thread list` shows a thread that asked a question as `needs input`. `fwai thread send` answers that question instead of queuing a new turn.
