# Subagents and delegation

fwai supports running parallel agents—either spawned natively by a provider or delegated through fwai's orchestration tools—so a parent thread can split up research, implementation, or reviews across models, worktrees, or machines.

On web and desktop, the **Subagents** tab and thread details are shown only in [professional mode](./README.md#general-and-professional-mode).

## Two kinds of subagents

| Type                         | How it starts                                                                                       | Interactive?                                | Where approvals go                                       |
| ---------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------- | -------------------------------------------------------- |
| **fwai-delegated subagent**  | Agent calls `delegate_task` (supports choosing another provider/model, or an isolated git worktree) | Yes—has its own composer                    | In the child thread (and surfaced via parent)            |
| **Provider-native subagent** | Spawned internally by Claude, Codex, Antigravity, or fx                                             | Read-only—message the parent thread instead | Bubbles up to the parent thread with the subagent's name |

> Tip: Type `@` and part of a model name (such as `@opus`) in your prompt to tell the agent which model to delegate to without changing the current thread's model.

## Follow and manage subagents

- Expand the work duration and select a subagent to see its timeline. Use **Show more** to reveal the remaining agents in place and **Show less** to shorten the list. On mobile, tap the agent count beside the collapsed duration to open **Agents**.
- **Side panel vs. main view**: On web and desktop, subagents open as a tab in the right panel by default (`Cmd`/`Ctrl`-click or middle-click opens in the main view). Change the default in **Settings → Chat → Open subagents and side chats in**.
- **Stopping & archiving**: Pressing **Stop** on a parent thread also stops its delegated subagents. Wait for or cancel active delegated tasks before archiving the parent thread.
- **fwai Bot**: In [fwai Bot](./personal-agent.md#its-window)'s window, **Stop** ends only the current reply; its delegated tasks keep running and report back. <!-- fwai: #740 -->
- **Permissions**: A delegated subagent can never exceed its parent thread's [permission mode](./permission-modes.md).
- **PR watching**: Subagents cannot watch pull requests—the parent thread watches PRs instead.
- **fwai Bot's tasks**: When a task fwai Bot started asks you a question, it appears above the composer in its window under the task's name, so you can answer without opening the task. You can keep messaging fwai Bot while it waits. An answer given in the task itself, or on another device, clears it here too.
