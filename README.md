# fwai

Downloads for the fwai desktop app and the `fwai` CLI: [latest release](https://github.com/dobig/fwai-releases/releases/latest).

| Platform                       | Desktop app | CLI                                       |
| ------------------------------ | ----------- | ----------------------------------------- |
| macOS, Apple silicon           | `arm64.dmg` | `darwin-arm64.tar.gz`                     |
| macOS, Intel                   | `x64.dmg`   | —                                         |
| Linux x64 / arm64              | `.AppImage` | `linux-x64.tar.gz` / `linux-arm64.tar.gz` |
| Windows x64 / arm64 (unsigned) | `.exe`      | `win32-x64.zip` / `win32-arm64.zip`       |

Install the CLI on a server:

```sh
curl -fsSL https://raw.githubusercontent.com/dobig/fwai-releases/prod/scripts/install.sh | sh
```

```powershell
irm https://raw.githubusercontent.com/dobig/fwai-releases/prod/scripts/install.ps1 | iex
```

Linux hosts need glibc and `libatomic1`. See [docs/user](docs/user/install.md) for more.

The desktop apps bundle [Mutagen](https://github.com/mutagen-io/mutagen) for cloud file sync, built from source without its SSPL-licensed parts (MIT; see [native/mutagen](native/mutagen/README.md)).

This repository holds the source the releases are built from. It is published from our private repository on every release, so pull requests here are not merged; open an issue instead. Branches: `prod` is the latest release, `staging` the code on our staging services (staging builds are made on request, as drafts for maintainers), `main` the latest development snapshot.
