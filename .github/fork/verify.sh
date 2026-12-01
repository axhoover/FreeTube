#!/usr/bin/env bash
# Fork-specific: the checks that gate merges into the fork's stable branch.
# Used by fork-ci.yml (pull requests) and fork-upstream-sync.yml (upstream release merges).
# Must run without any secrets in the environment, as it executes dependency install scripts.
set -euo pipefail

pnpm install --frozen-lockfile
pnpm run lint
pnpm run pack

node --test src/renderer/helpers/tests/forkUpdates.test.mjs

# Run any test scripts that fork features add to package.json (e.g. "test:sync")
jq --raw-output '.scripts // {} | keys[] | select(test("^test(:|$)"))' package.json | while IFS= read -r script; do
  echo "::group::pnpm run $script"
  pnpm run "$script"
  echo '::endgroup::'
done
