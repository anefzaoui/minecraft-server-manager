#!/bin/bash
# The checks a change must pass before a pull request: the gates CI's `checks` and `tests` jobs run,
# in one command (`pnpm run check`). Agents' stop hook runs it too (.claude/hooks/on_stop.py).
# test/check-script.test.js fails when CI gains a gate this script lacks.
set -u
cd "$(dirname "$0")/.." || exit 2

failed=()
step() { # step <name>: run one package.json script, remember it if it fails
  echo "== $1"
  pnpm run "$1" || failed+=("$1")
}

# Cheapest first.
step lint
step format:check
step typecheck
step build
step test

if [ ${#failed[@]} -eq 0 ]; then
  echo "All checks passed."
  exit 0
fi
echo "Failed: ${failed[*]}"
exit 1
# Left for CI and the verify skill: the Docker image build, the website, the installer scenarios,
# and running the panel for real.
