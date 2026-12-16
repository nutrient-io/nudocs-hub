#!/usr/bin/env bash
# Exercise draft retries against a local fake GitHub CLI. Never contact a registry.
set -euo pipefail
export RUNNER_TEMP
RUNNER_TEMP=$(mktemp -d)
trap 'rm -rf "$RUNNER_TEMP"' EXIT
export GITHUB_REPOSITORY=example/hub GITHUB_REF_NAME=v0.1.1 GITHUB_OUTPUT=$RUNNER_TEMP/output
export remote=$RUNNER_TEMP/assets
mkdir "$remote"
archive=nudocs-hub.oci.tar

gh() {
  case "$1 $2" in
    "release view") echo mock-url ;;
    "api mock-url")
      for asset in "$remote"/*; do
        [[ -f "$asset" ]] || continue
        jq -n --arg name "${asset##*/}" --arg sha "$(sha256sum "$asset" | cut -d' ' -f1)" \
          '{name: $name, digest: ("sha256:" + $sha)}'
      done | jq -s --argjson draft "${draft:-true}" '{draft: $draft, assets: .}' ;;
    "release download") cp "$remote/$5" . ;;
    "release upload") test ! -e "$remote/$4" && cp "$4" "$remote/" ;;
    *) exit 2 ;;
  esac
}
export -f gh
run() { bash scripts/release-archive.sh "$@"; }
reject() {
  if run "$@"; then
    echo "Unexpected success: $*" >&2
    exit 1
  fi
}

run restore
test ! -s "$GITHUB_OUTPUT"
echo original > "$RUNNER_TEMP/$archive"
(cd "$RUNNER_TEMP" && sha256sum "$archive" > "$archive.sha256")
run attach
run attach
mv "$remote/$archive.sha256" "$RUNNER_TEMP/backup"
run attach
cmp "$remote/$archive.sha256" "$RUNNER_TEMP/backup"
mv "$RUNNER_TEMP/$archive" "$RUNNER_TEMP/original"
run restore
grep -qx 'restored=true' "$GITHUB_OUTPUT"
cmp "$RUNNER_TEMP/original" "$RUNNER_TEMP/$archive"
draft=false reject attach
echo changed > "$remote/$archive.sha256"
reject attach
mv "$remote/$archive" "$RUNNER_TEMP/removed"
reject restore
echo "Draft archive retry checks passed"
