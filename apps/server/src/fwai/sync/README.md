# Cloud sync agent socket

The desktop's Mutagen daemon reaches a hosted environment's files through this WebSocket instead of
ssh ([#366](https://github.com/dobig/fwai_code/issues/366), [#377](https://github.com/dobig/fwai_code/issues/377)).
The client side is an `ssh` shim on `MUTAGEN_SSH_PATH` ([#378](https://github.com/dobig/fwai_code/issues/378)).
Constants and message schemas are in [`packages/contracts/src/fwai/sync.ts`](../../../../../packages/contracts/src/fwai/sync.ts).

## What Mutagen asks the shim to run

Mutagen's ssh transport (v0.18.1, `pkg/agent/dial.go`) runs, relative to the remote home:

```
ssh -oConnectTimeout=5 -oServerAliveInterval=10 -oServerAliveCountMax=1 [-p port] [user@]host \
  ".mutagen/agents/0.18.1/mutagen-agent synchronizer --log-level=info"
```

The shim maps that command line to the query below and the process's stdio to the socket. The
environment ships its agent preinstalled, so the shim never needs Mutagen's install path
(`uname -s -m`, `scp`, `mutagen-agent install`): Mutagen tries it only when the first connection
fails with exit code 126/127 or "command not found", so **the shim must never exit 126 or 127**
and must not print "command not found". Refuse any other command (forwarder, install, probes)
locally with exit code 1.

## Request

`GET /api/fwai/sync/agent?mutagenVersion=0.18.1&command=synchronizer&logLevel=info` upgraded to a
WebSocket, on the environment's normal origin (direct route or fwai Connect tunnel, whichever the
client already uses).

| Parameter        | Required | Values                                                               |
| ---------------- | -------- | -------------------------------------------------------------------- |
| `mutagenVersion` | yes      | The client's Mutagen version, e.g. `0.18.1` (a `-suffix` is ignored) |
| `command`        | yes      | `synchronizer` only                                                  |
| `logLevel`       | no       | `disabled`, `error`, `warn`, `info` (default), `debug`, `trace`      |

The server runs `$T3CODE_FWAI_MUTAGEN_AGENT synchronizer --log-level=<level>` (default agent path
`/opt/mutagen/mutagen-agent`) in the server user's home directory, with only `HOME`, `USER`,
`LOGNAME`, `PATH`, `LANG`, `LC_ALL`, `TMPDIR` and `TZ` from its environment. Nothing else from the
client reaches the command line.

### Authentication

The same environment session any client uses, checked like the RPC socket:

- `Authorization: Bearer <session token>` on the upgrade request (Node clients can set headers), or
- `?wsTicket=<ticket>` from `POST /api/auth/websocket-ticket/rpc` made with the session's normal
  HTTP auth. A DPoP-bound session adds `&dpop=<proof>` for the socket URL, exactly as for `/ws`.

The session must hold `terminal:operate` and `filesystem:write` (the desktop's own session does)
and must be the owner's: a collaborator session on a shared environment is refused, as are MCP
client sessions.

## Frames

| Direction       | Frame  | Meaning                                                                  |
| --------------- | ------ | ------------------------------------------------------------------------ |
| client → server | binary | Bytes for the agent's stdin                                              |
| client → server | text   | `{"type":"eof"}`: the shim's stdin ended; the agent's stdin is closed    |
| client → server | text   | `{"type":"pong"}`: answer to `ping` (any frame counts as liveness)       |
| server → client | binary | Bytes from the agent's stdout                                            |
| server → client | text   | `{"type":"stderr","data":"…"}`: agent stderr (UTF-8); write it to stderr |
| server → client | text   | `{"type":"exit","code":0,"signal":null}`: the agent exited               |
| server → client | text   | `{"type":"error","code":"…","message":"…"}`: refused; a close follows    |
| server → client | text   | `{"type":"ping"}`: sent every 10 s; answer with `pong`                   |

Unknown text frames are ignored by both sides. Stdout and stderr go only to the connecting session;
the server does not log or store them.

## Errors and closing

Before the upgrade, a missing or invalid credential answers HTTP **401**; missing scopes or a
collaborator session answer **403**. After the upgrade, every refusal is an `error` frame and then a
close with its code:

| `code`              | Close | When                                                                  |
| ------------------- | ----- | --------------------------------------------------------------------- |
| `invalid_request`   | 4400  | Missing/unknown `mutagenVersion`, `command` or `logLevel`             |
| `idle_timeout`      | 4408  | Nothing received from the client for 25 s                             |
| `version_mismatch`  | 4409  | Client and agent differ in major.minor.patch (Mutagen requires equal) |
| `too_many_agents`   | 4429  | The session already runs 8 agents                                     |
| `git_busy`          | 4423  | A git command holds a lock in a synced repository (see below)         |
| `agent_unavailable` | 4503  | The agent is missing, does not report a version, or cannot start      |

After the agent exits on its own, its remaining stdout and stderr are sent, then `exit`, then close
**1000**. The shim exits with the agent's code (signalled: 128 + signal number, or 1), never 126 or 127. After an `error` or an unexpected close the shim writes the message to stderr and exits 1;
Mutagen then retries the session on its own schedule.

When the socket closes or goes silent for 25 s, the server stops the agent (SIGTERM, SIGKILL after
3 s). The client should treat 25 s without any frame from the server as a dead link and exit, so
Mutagen notices a black-holed connection within the same window as its ssh keepalive.

## Turn barrier

A turn starts on this server, but only the desktop holding a binding can flush it: its Mutagen
daemon runs there, and a laptop's file watcher can lag by seconds ([#380](https://github.com/dobig/fwai_code/issues/380)).

- The desktop window keeps one `fwai.sync.serve` stream open per environment it syncs with. Its
  payload is every binding that desktop holds for the environment (id, remote path, ignores);
  the server stores them in `fwai_sync_bindings`, replacing what the same session registered
  before, so a turn knows a folder is synced even while the desktop is offline.
- With every window closed (the app still running, macOS), a hidden desktop renderer serves the
  stream instead, and hands it back the moment a window opens. Both run the same environment
  session; a flush goes to whichever stream connected last, and a closing stream releases only
  bindings it still owns, so the handover never leaves two answering or none for long.
- A desktop's local fwai server can run sync instead of its main process (#415, behind
  `T3CODE_FWAI_SYNC_IN_SERVER`, see `apps/server/src/fwai/localSync/`). It opens the same stream
  over its own link to the environment and names its computer (`deviceId`): its bindings then
  replace what that computer registered before, whatever the session (which changes on every
  reconnect), and `FwaiSyncBarrier.flush({ path, deviceId })` flushes that computer alone.
- Before a turn whose `cwd` overlaps a binding (`FwaiSyncTurnContext.ts`, hung on
  `LinkTurnContext`'s contributions), the server pushes `{requestId, bindingId}` down that
  stream; the window calls the desktop's `flush` and answers with `fwai.sync.reportFlush`
  (flushed, conflicts, problems). It waits up to 5 s, then starts anyway.
- The turn gets a `fwai_sync_context` block only when there is something to say: the flush was
  not confirmed (offline, timeout, paused, error), open conflicts, or files modified since the
  thread's previous run ended (a bounded scan of the folder; Mutagen does not carry modification
  times, so a synced file is dated when it landed). Codex takes it as app context; other
  providers see it ahead of the prompt.
- `FwaiSyncTurnHooks.beforeAgentTurn` runs after the flush and before the turn, for a pre-turn
  snapshot. `FwaiSyncBarrier.flush({ path })` is the service method other callers use.
- Both RPCs need `filesystem:write` and are refused to collaborator sessions.

## Command barrier

`run_on_local` (#410) wraps a command in a folder the target computer syncs in two barriers, in
the per-folder lock of `LocalExecService`: flush that computer only, the computer re-reads the
folder as its baseline (`BindingSafety.rescanBaseline`, so the cloud's deletions just flushed in
are not the command's), the command, a re-read that judges every deletion now (`rescanNow`, past
the 300 ms window that takes deletions as Mutagen's own, and looking at git's locks at once), then
a flush back marked `handoff`. Only held deletions skip that flush; a git hold here or there is
waited through.

Every barrier flush (a turn's, 5 s, or a command's, 30 s) carries its deadline (`timeoutMs`). The
computer delivers what its watcher holds, waits and reconnects through `git-local`/`git-cloud`
holds within it, cycles, settles conflicts and confirms with another cycle that they are gone. From
the baseline re-read until the handoff flush the computer starts no cycles of its own and settles
nothing, so a clash mid-command waits for the handoff, where its version wins. The window closes
only when the handoff flush ends clean; with clashes left open (a dropped link, the deadline) it
stays until the first clean cycle or a minute passes, settling them as the command's, and the flush
answers `flushed: false`. A flush ends early only for conflicts the settler gave up on, which it
reports as they are. A stopped or timed
out command still gets the flush back; when the flush back fails the agent is told the folder in
the cloud is a stale copy. Conflicts settled around a command come back in its result
(`syncEvents`), not in the next turn's context.

## Sync safety

The desktop settles conflicts and holds mass deletions on its side (`apps/server/src/fwai/localSync/`;
the copy in `apps/desktop/src/fwai/sync/` runs only where the local server cannot sync). The
session's local side runs with `--watch-mode-alpha=no-watch`, so local changes reach Mutagen only
when the desktop's own watcher asks for a cycle after checking a batch's deletions. Locks, editor
swaps and the cloud server's own git bookkeeping are never synced (`settle/fileClasses.ts`); a
session made with older built-in ignores is recreated right after a clean flush.

A conflict settles by one chain for every tool (`localSync/settle/precedence.ts`): the same outcome
on both sides; the only side that changed anything that matters since the ancestor (the git index
compares entries, not stat data, by a hash cached per Mutagen ancestor digest on the computer); a
version that supersedes the other (a git fast-forward); the computer inside a `run_on_local`
window; files that move together (a repository's index, HEAD, refs and merge state; a SQLite
database and its journals) follow their primary; otherwise the cloud. A database settles with its journals as one unit (one copy, restored together): every member must
still be as read before any is written, the journals are written before the database, and a
database with a member that cannot settle in place is left whole. Merge or rebase state only the
losing side has is removed. The winner's bytes replace
the loser's in one rename on the losing side, the cloud's through `fwai.sync.settle` (owner only,
refused when the file changed since or git there lacks the objects). Losers are dropped (rebuilt
files, lossless settlements), kept as `fwai-conflict/*` branches (refs and staged indexes, pruned
after 30 days) or copied outside the folder (the computer's state directory or this server's,
deleted after 7 days) with a restore in the sync details. Folders and files over 32 MB, and
environments without `fwai.sync.settle`, settle the old way: the cloud's version, the local one
moved out. A link that drops mid-settlement leaves the conflict for the next cycle instead. Settled conflicts, kept branches and held deletions travel with the next flush report
(`events`) into the turn's `fwai_sync_context`.

This side does two things, both only when `T3CODE_FWAI_SYNC_WORKSPACE_ROOT` (`~/workspace` in the
cloud image) is set:

- **Git activity.** While a git command holds `index.lock`, `HEAD.lock`, `packed-refs.lock`,
  `config.lock` or `shallow.lock` in a repository up to two levels under the workspace root, and
  for a second after, the endpoint refuses new agents and ends running ones with `git_busy`. The
  desktop shows sync as paused for git and keeps retrying, so a `stash`, `checkout` or `rebase`
  here never sweeps up files arriving mid-command. Locks older than ten minutes are treated as
  left behind by a crashed git, and a lock a conflict settlement holds while it swaps a git file
  in is not a git command.
- **Cloud history** (`FwaiSyncSnapshots`). Each registered binding's folder inside the workspace
  root is snapshotted into `<home>/fwai-snapshots/<root key>/<UTC stamp>/` before agent turns
  (`FwaiSyncTurnHooks.beforeAgentTurn`, at most every 30 s per folder) and on a schedule. Files
  are copied in from the workspace and hard-linked between snapshots when size and mtime match, so
  an unchanged file costs nothing; a snapshot identical to the previous one is not kept. `.git` and
  the default sync ignores are skipped. Old snapshots go by age, then by the store's distinct
  bytes, but each folder's newest stays. A restore, by file or of the whole folder, snapshots
  first so it can be undone. The owner-only `fwai.syncSnapshots.*` RPCs list, create, list a
  file's versions and restore.
