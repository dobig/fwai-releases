#!/usr/bin/env bash
# Mobile over-the-air updates: publish, withdraw, rollback, list, and the
# signing certificates (init-root, issue-leaf, rotate). See docs/fwai/release.md.
#
#   scripts/fwai-mobile-update.sh publish --stage staging|prod [--platform ios|android|all] [--app main|cn|all]
#   scripts/fwai-mobile-update.sh withdraw|rollback --stage <s> --platform <p> --runtime <rv>
#   scripts/fwai-mobile-update.sh list --stage <s>
#   scripts/fwai-mobile-update.sh init-root --out <file.age> | issue-leaf|rotate --root-key <file.age>
set -euo pipefail
exec node "$(cd "$(dirname "$0")" && pwd)/fwai-mobile-update.ts" "$@"
