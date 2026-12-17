# Mutagen for cloud file sync

fwai syncs a project between the desktop and its cloud environment with [Mutagen](https://github.com/mutagen-io/mutagen) ([#366](https://github.com/dobig/fwai_code/issues/366), build [#376](https://github.com/dobig/fwai_code/issues/376)). We build it ourselves from source, at build time, for both ends:

- the cloud image's `mutagen-agent` (the image's Dockerfile builds it in its `mutagen` stage), and
- the desktop app's `mutagen` and `mutagen-agent`, in every stage and on every platform: `scripts/fwai-desktop-mutagen.sh` builds the target being packaged, run by `scripts/fwai-build-desktop.sh` and by the release workflow (`release-target.yml`, step "Build Mutagen").

Both run `build.sh` with the pins in `version` (Mutagen tag and commit, Go toolchain, minimum macOS), so the two ends always speak the same Mutagen version. Nothing is published separately; the source and these scripts are public with the rest of the desktop app's code.

```sh
native/mutagen/build.sh                    # all targets into ./dist
native/mutagen/build.sh --out /tmp/m linux-arm64 darwin-arm64
```

Needs `git` and any Go ≥ 1.21 (`brew install go`; the release workflow installs the pinned one with `actions/setup-go`); `GOTOOLCHAIN` then fetches the pinned Go. darwin targets need a Mac: the CLI watches files with FSEvents through cgo, and Go passes the matching `-arch` to clang, so one Mac builds arm64 and x64. Linux and Windows build anywhere.

## No SSPL code

Mutagen is MIT except its `sspl/` tree (its own `LICENSE` says so) (xxh128 hashing, zstd compression, Linux fanotify watching), which only builds with the `mutagensspl` tag. Official release binaries include it; ours never do, and fwai's sync uses none of it (sha1, deflate and inotify are MIT). `build.sh` builds with only `mutagencli` / `mutagenagent` and fails a binary when

1. `go version -m` shows tags other than those, or `mutagensspl`;
2. `go list -deps` for that target includes a `github.com/mutagen-io/mutagen/sspl/...` package;
3. its bytes contain `mutagen-io/mutagen/sspl` (Go keeps package paths in function names, even stripped) or "Server Side Public License" (the notice an SSPL build carries).

A build with `mutagensspl` trips all three.

## Reproducible

`-trimpath -ldflags='-s -w'`, the pinned Go and fixed `GOAMD64`/`GOARM64` give identical bytes on any host for the cgo-free targets (Linux, Windows); `binaries.sha256` pins them and `build.sh` checks them unless `--no-verify`, so the image's agent is the one recorded here. darwin binaries link the host's macOS SDK, so they are reproducible per Xcode/Command Line Tools version and not pinned. After changing `version`, rebuild all targets and replace `binaries.sha256` with `cd dist && shasum -a 256 linux-*/mutagen* win32-*/*.exe` (binaries only). Changing `ssh-shim/` changes `win32-*/ssh.exe` the same way.

## Licenses

Each target directory carries Mutagen's `LICENSE` (MIT) and `THIRD_PARTY_NOTICES.txt`, the output of `mutagen legal`: Mutagen's and every bundled dependency's notice. Both ship next to the binaries: `/opt/mutagen/` in the image, `Resources/mutagen/` in the desktop app. The ssh shim is fwai's own code, under the repository's license. On macOS electron-builder signs (hardened runtime) and notarizes the binaries in `Resources/mutagen/` with the app, like every other binary in the bundle.

## How each end runs it

- **Cloud**: the agent is at `/opt/mutagen/mutagen-agent`, also `$T3CODE_FWAI_MUTAGEN_AGENT`. The Mutagen client asks its transport to run `.mutagen/agents/<version>/mutagen-agent synchronizer --log-level=<level>` and, when that fails, to install the agent by copying it over. The sync endpoint (#377) does not use that path or Mutagen's install: it runs `$T3CODE_FWAI_MUTAGEN_AGENT synchronizer …` itself and joins its stdio to the WebSocket.
- **Desktop**: `Resources/mutagen/mutagen` (`.exe` on Windows) is the CLI the sync manager (#378) runs. Mutagen reaches the cloud through `ssh` found in `MUTAGEN_SSH_PATH`, which the local server fills with its shim: `/bin/sh` launchers on macOS and Linux, and on Windows copies of `Resources/mutagen/ssh.exe`, built by `build.sh` from `ssh-shim/` for the win32 targets and pinned in `binaries.sha256` (#417). It is a Go `.exe` because `cmd.exe` splits `-oKey=Value`, and it talks loopback TCP to the server because a named pipe cannot half-close. `go test ./...` in `ssh-shim/` checks it. Local endpoints run inside the Mutagen daemon, so the desktop never runs its own `mutagen-agent`; it ships for completeness and costs ~8 MB. Without Mutagen's agent bundle (`mutagen-agents.tar.gz`) the CLI cannot install agents remotely, which the endpoint above makes unnecessary.
