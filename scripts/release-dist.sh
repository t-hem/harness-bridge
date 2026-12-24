#!/usr/bin/env bash
# Publish the built npm package as a git ref, for consumers that install from git until the
# package is on npm:  "harness-bridge": "github:t-hem/harness-bridge#dist/v<version>"
#
# Builds clients/typescript, packs it exactly as `npm publish` would, and commits the packed
# contents as the root of the orphan branch `dist` (one commit per version), tagged dist/v<version>.
# Usage: scripts/release-dist.sh [--push]
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
version=$(node -p 'require("./clients/typescript/package.json").version')
tag="dist/v$version"
if git rev-parse -q --verify "refs/tags/$tag" >/dev/null; then echo "$tag already exists" >&2; exit 1; fi
[ -z "$(git status --porcelain)" ] || { echo "working tree is not clean" >&2; exit 1; }
source=$(git rev-parse HEAD)

npm run build -w harness-bridge >/dev/null
work=$(mktemp -d)
trap 'rm -rf "$work"; git worktree remove --force "$work/tree" 2>/dev/null || true' EXIT
(cd clients/typescript && npm pack --silent --pack-destination "$work" >/dev/null)
mkdir "$work/pkg" && tar -xzf "$work"/harness-bridge-*.tgz -C "$work/pkg" --strip-components=1

if git rev-parse -q --verify refs/heads/dist >/dev/null || git fetch -q origin dist:dist 2>/dev/null; then
  git worktree add -q "$work/tree" dist
else
  git worktree add -q --detach "$work/tree" && (cd "$work/tree" && git checkout -q --orphan dist && git rm -rq --cached . >/dev/null 2>&1 || true)
fi
(cd "$work/tree" && find . -mindepth 1 -maxdepth 1 ! -name .git -exec rm -rf {} + && cp -a "$work/pkg/." . && git add -A \
  && git -c user.name="$(git config user.name || echo harness-bridge)" commit -q -m "harness-bridge $version (built from $source)" && git tag "$tag")
echo "Created $tag from $source"
if [ "${1:-}" = "--push" ]; then git push -q origin dist "refs/tags/$tag"; echo "Pushed dist and $tag"; fi
