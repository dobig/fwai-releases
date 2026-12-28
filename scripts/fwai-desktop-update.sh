#!/usr/bin/env bash
# Desktop hot updates (web client + local server): publish, withdraw, rollback,
# list, and the desktop signing certificate (issue-leaf, rotate). The root is
# the mobile one (fwai-mobile-update.sh init-root). See docs/fwai/release.md.
#
#   scripts/fwai-desktop-update.sh publish --stage staging|prod [--force]   # exit 3: needs a full release
#   scripts/fwai-desktop-update.sh withdraw|rollback --stage <s> --runtime <fingerprint>
#   scripts/fwai-desktop-update.sh list --stage <s>
#   scripts/fwai-desktop-update.sh plan --stage <s>                         # full, hot or skip; exit 3: bump the version
#   scripts/fwai-desktop-update.sh due --stage <s>          # one line; exits 0 due, 1 not due, 2 error
#   scripts/fwai-desktop-update.sh issue-leaf|rotate --root-key <file.age> [--identity <age key>]
set -euo pipefail
exec node "$(cd "$(dirname "$0")" && pwd)/fwai-desktop-update.ts" "$@"
