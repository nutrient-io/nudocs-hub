#!/usr/bin/env bash
# Preserve the original BuildKit export across retries (rebuilds can change provenance).
set -euo pipefail
export GH_REPO="$GITHUB_REPOSITORY"
cd "$RUNNER_TEMP"
archive=nudocs-hub.oci.tar
checksum=$archive.sha256
# Use REST for digests even on gh versions which omit them from release view.
url=$(gh release view "$GITHUB_REF_NAME" --json apiUrl --jq .apiUrl)
release=$(gh api "$url")
jq -e '.draft' <<<"$release" >/dev/null || { echo "Refusing to modify a published release" >&2; exit 1; }

has_asset() {
  jq -e --arg name "$1" 'any(.assets[]; .name == $name)' <<<"$release" >/dev/null
}

case "$1" in
  restore)
    if has_asset "$archive"; then
      gh release download "$GITHUB_REF_NAME" --pattern "$archive"
      echo "restored=true" >> "$GITHUB_OUTPUT"
    elif has_asset "$checksum"; then
      echo "Orphaned checksum on draft. Review the assets before retrying." >&2
      exit 1
    fi
    ;;
  attach)
    # The workflow has checked the archive contents, SHA and release version.
    # Compare GitHub's digest before accepting an existing asset. Never overwrite.
    for file in "$archive" "$checksum"; do
      if has_asset "$file"; then
        digest=$(jq -r --arg name "$file" '.assets[] | select(.name == $name) | .digest' <<<"$release")
        if [[ "$digest" != "sha256:$(sha256sum "$file" | cut -d' ' -f1)" ]]; then
          echo "Digest missing or mismatch for $file. Review draft assets." >&2
          exit 1
        fi
      else
        gh release upload "$GITHUB_REF_NAME" "$file"
      fi
    done
    ;;
  *) exit 2 ;;
esac
