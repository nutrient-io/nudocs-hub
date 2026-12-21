#!/usr/bin/env bash
set -euo pipefail

# Verifies GitHub CLI release integrity against immutable tag commit SHAs, release IDs,
# and exact verified asset (name:id:state) sets. Used by .github/workflows/cli-publish.yml
# and packages/cli/publish-release.sh immediately before publishing or promoting latest.json.
# Note: configure a GitHub tag ruleset (immutable tags for `cli-v*`) to close the remaining
# cross-service race window after the final conditional write.

cmd=${1:-}
CLEANUP_DIRS=()
cleanup() {
  if [ "${#CLEANUP_DIRS[@]}" -gt 0 ]; then
    rm -rf "${CLEANUP_DIRS[@]}"
  fi
}
trap cleanup EXIT

verify_tag() {
  : "${GITHUB_REPOSITORY:?Set GITHUB_REPOSITORY}"
  : "${GITHUB_REF_NAME:?Set GITHUB_REF_NAME}"
  : "${CLI_RELEASE_BUILD_SHA:?Set CLI_RELEASE_BUILD_SHA}"

  local ref_json obj_type obj_sha hops tag_json
  ref_json=$(gh api "repos/${GITHUB_REPOSITORY}/git/ref/tags/${GITHUB_REF_NAME}")
  obj_type=$(printf '%s' "$ref_json" | jq -r '.object.type // ""')
  obj_sha=$(printf '%s' "$ref_json" | jq -r '.object.sha // ""')
  hops=0
  while [ "$obj_type" = "tag" ]; do
    hops=$((hops + 1))
    if [ "$hops" -gt 10 ]; then
      echo "ERROR: annotated tag chain exceeded 10 hops for ${GITHUB_REF_NAME}" >&2
      exit 1
    fi
    tag_json=$(gh api "repos/${GITHUB_REPOSITORY}/git/tags/${obj_sha}")
    obj_type=$(printf '%s' "$tag_json" | jq -r '.object.type // ""')
    obj_sha=$(printf '%s' "$tag_json" | jq -r '.object.sha // ""')
  done
  if [ "$obj_type" != "commit" ] || [ "$obj_sha" != "$CLI_RELEASE_BUILD_SHA" ]; then
    echo "ERROR: remote tag ${GITHUB_REF_NAME} resolves to ${obj_type}:${obj_sha}, expected checked-out build commit ${CLI_RELEASE_BUILD_SHA}" >&2
    exit 1
  fi
}

snapshot_assets() {
  local release_json_file=${1:-}
  local expected_names_file=${2:-}
  local out_snapshot_file=${3:-}
  if [ ! -f "$release_json_file" ] || [ ! -f "$expected_names_file" ] || [ -z "$out_snapshot_file" ]; then
    echo "Usage: bash verify-github-release.sh snapshot-assets <release-json> <expected-names> <out-snapshot>" >&2
    exit 2
  fi

  local tmp_dir
  tmp_dir=$(mktemp -d)
  CLEANUP_DIRS+=("$tmp_dir")

  LC_ALL=C sort "$expected_names_file" > "$tmp_dir/expected-names"
  local expected_count actual_count
  expected_count=$(wc -l < "$tmp_dir/expected-names" | tr -d '[:space:]')
  actual_count=$(jq '.assets | length' "$release_json_file")
  if [ "$actual_count" -ne "$expected_count" ]; then
    echo "ERROR: GitHub release has ${actual_count} asset(s), expected exactly ${expected_count}" >&2
    exit 1
  fi

  jq -r '.assets[] | .name' "$release_json_file" | LC_ALL=C sort > "$tmp_dir/actual-names"
  if ! cmp -s "$tmp_dir/expected-names" "$tmp_dir/actual-names"; then
    echo "ERROR: GitHub release asset set does not match the exact expected filenames (unexpected or missing asset detected):" >&2
    diff -u "$tmp_dir/expected-names" "$tmp_dir/actual-names" >&2 || true
    exit 1
  fi

  local non_uploaded
  non_uploaded=$(jq '[.assets[] | select(.state != "uploaded")] | length' "$release_json_file")
  if [ "$non_uploaded" -ne 0 ]; then
    echo "ERROR: GitHub release contains ${non_uploaded} non-uploaded asset(s)" >&2
    exit 1
  fi

  jq -c '[.assets[] | {name: .name, id: .id, state: .state}] | sort_by(.name, .id, .state)' "$release_json_file" > "$out_snapshot_file"
}

verify_release() {
  local expected_draft=${1:-}
  local expected_snapshot_file=${2:-}
  if [ "$expected_draft" != "true" ] && [ "$expected_draft" != "false" ]; then
    echo "Usage: bash verify-github-release.sh verify-release <true|false> <expected-snapshot>" >&2
    exit 2
  fi
  if [ ! -f "$expected_snapshot_file" ]; then
    echo "ERROR: missing verified asset snapshot file: ${expected_snapshot_file}" >&2
    exit 1
  fi
  : "${GITHUB_REPOSITORY:?Set GITHUB_REPOSITORY}"
  : "${GITHUB_REF_NAME:?Set GITHUB_REF_NAME}"
  : "${CLI_RELEASE_ID:?Set CLI_RELEASE_ID}"

  verify_tag

  local tmp_dir rel_json got_id got_tag got_draft got_pre
  tmp_dir=$(mktemp -d)
  CLEANUP_DIRS+=("$tmp_dir")

  rel_json=$(gh api "repos/${GITHUB_REPOSITORY}/releases/${CLI_RELEASE_ID}")
  got_id=$(printf '%s' "$rel_json" | jq -r '.id')
  got_tag=$(printf '%s' "$rel_json" | jq -r '.tag_name')
  got_draft=$(printf '%s' "$rel_json" | jq -r '.draft')
  got_pre=$(printf '%s' "$rel_json" | jq -r '.prerelease')
  if [ "$got_id" != "$CLI_RELEASE_ID" ] || [ "$got_tag" != "$GITHUB_REF_NAME" ] || [ "$got_draft" != "$expected_draft" ] || [ "$got_pre" != "false" ]; then
    echo "ERROR: GitHub release ${GITHUB_REF_NAME} (id=${got_id}, expected=${CLI_RELEASE_ID}, tag=${got_tag}, draft=${got_draft}, expected_draft=${expected_draft}, prerelease=${got_pre}) failed verification" >&2
    exit 1
  fi

  printf '%s' "$rel_json" | jq -c '[.assets[] | {name: .name, id: .id, state: .state}] | sort_by(.name, .id, .state)' > "$tmp_dir/current-snapshot"
  if ! cmp -s "$expected_snapshot_file" "$tmp_dir/current-snapshot"; then
    echo "ERROR: GitHub release id=${CLI_RELEASE_ID} asset set or asset IDs changed since verification; refusing publication/promotion" >&2
    diff -u "$expected_snapshot_file" "$tmp_dir/current-snapshot" >&2 || true
    exit 1
  fi
}

upload_draft_asset() {
  local rel_id=${1:-}
  local file_path=${2:-}
  if [ -z "$rel_id" ] || [ -z "$file_path" ] || [ ! -f "$file_path" ]; then
    echo "Usage: bash verify-github-release.sh upload-draft-asset <release-id> <file-path>" >&2
    exit 2
  fi
  : "${GITHUB_REPOSITORY:?Set GITHUB_REPOSITORY}"
  : "${GITHUB_REF_NAME:?Set GITHUB_REF_NAME}"
  : "${GH_TOKEN:?Set GH_TOKEN}"

  verify_tag

  local rel_json got_id got_tag got_draft got_pre upload_base base_name content_type
  rel_json=$(gh api "repos/${GITHUB_REPOSITORY}/releases/${rel_id}")
  got_id=$(printf '%s' "$rel_json" | jq -r '.id')
  got_tag=$(printf '%s' "$rel_json" | jq -r '.tag_name')
  got_draft=$(printf '%s' "$rel_json" | jq -r '.draft')
  got_pre=$(printf '%s' "$rel_json" | jq -r '.prerelease')
  upload_base=$(printf '%s' "$rel_json" | jq -r '.upload_url // "" | sub("\\{.*$"; "")')
  if [ "$got_id" != "$rel_id" ] || [ "$got_tag" != "$GITHUB_REF_NAME" ] || [ "$got_draft" != "true" ] || [ "$got_pre" != "false" ] || [ -z "$upload_base" ]; then
    echo "ERROR: release id=${rel_id} failed pre-upload draft verification (id=${got_id}, tag=${got_tag}, draft=${got_draft}, prerelease=${got_pre})" >&2
    exit 1
  fi

  base_name=$(basename "$file_path")
  content_type="application/octet-stream"
  case "$base_name" in
    SHA256SUMS|LICENSE|NOTICE|THIRD-PARTY-NOTICES.txt) content_type="text/plain; charset=utf-8" ;;
  esac
  curl -q --proto '=https' --proto-redir '=https' --connect-timeout 10 --max-time 300 -fsSL \
    -X POST \
    -H "Authorization: Bearer ${GH_TOKEN}" \
    -H "Accept: application/vnd.github+json" \
    -H "Content-Type: ${content_type}" \
    --data-binary "@${file_path}" \
    "${upload_base}?name=${base_name}" >/dev/null
}

cleanup_starter_asset() {
  local rel_id=${1:-}
  local asset_id=${2:-}
  local expected_name=${3:-}
  if [ -z "$rel_id" ] || [ -z "$asset_id" ] || [ -z "$expected_name" ]; then
    echo "Usage: bash verify-github-release.sh cleanup-starter-asset <release-id> <asset-id> <asset-name>" >&2
    exit 2
  fi
  : "${GITHUB_REPOSITORY:?Set GITHUB_REPOSITORY}"
  : "${GITHUB_REF_NAME:?Set GITHUB_REF_NAME}"

  verify_tag

  local rel_json got_id got_tag got_draft got_pre
  rel_json=$(gh api "repos/${GITHUB_REPOSITORY}/releases/${rel_id}")
  got_id=$(printf '%s' "$rel_json" | jq -r '.id')
  got_tag=$(printf '%s' "$rel_json" | jq -r '.tag_name')
  got_draft=$(printf '%s' "$rel_json" | jq -r '.draft')
  got_pre=$(printf '%s' "$rel_json" | jq -r '.prerelease')
  if [ "$got_id" != "$rel_id" ] || [ "$got_tag" != "$GITHUB_REF_NAME" ] || [ "$got_draft" != "true" ] || [ "$got_pre" != "false" ]; then
    echo "ERROR: release id=${rel_id} failed pre-cleanup draft verification (id=${got_id}, tag=${got_tag}, draft=${got_draft}, prerelease=${got_pre})" >&2
    exit 1
  fi

  local fresh_matches fresh_count fresh_name fresh_state fresh_size
  fresh_matches=$(printf '%s' "$rel_json" | jq -c --arg aid "$asset_id" '[.assets[] | select((.id | tostring) == $aid)]')
  fresh_count=$(printf '%s' "$fresh_matches" | jq 'length')
  if [ "$fresh_count" -eq 0 ]; then
    echo "missing"
    return 0
  fi
  fresh_name=$(printf '%s' "$fresh_matches" | jq -r '.[0].name')
  fresh_state=$(printf '%s' "$fresh_matches" | jq -r '.[0].state')
  fresh_size=$(printf '%s' "$fresh_matches" | jq -r '.[0].size')
  if [ "$fresh_name" != "$expected_name" ]; then
    echo "ERROR: asset id=${asset_id} name changed from ${expected_name} to ${fresh_name}; refusing deletion" >&2
    exit 1
  fi
  if [ "$fresh_state" = "uploaded" ]; then
    # Upload finished between the initial listing and this fresh read: DO NOT delete!
    echo "uploaded"
    return 0
  fi
  if [ "$fresh_state" = "starter" ] && [ "$fresh_size" = "0" ]; then
    # GitHub asset deletion cannot be conditioned on `state == "starter"`. Refuse to delete any
    # starter asset unless its timestamp proves it has been idle for at least
    # CLI_RELEASE_STARTER_MIN_AGE_SECS (default 600s, twice the 300s upload max-time), preventing
    # deletion of an upload that finishes between the final read and DELETE.
    local min_age_secs now_epoch age_secs
    min_age_secs="${CLI_RELEASE_STARTER_MIN_AGE_SECS:-600}"
    now_epoch="${CLI_RELEASE_NOW_EPOCH:-$(date -u +%s)}"
    age_secs=$(printf '%s' "$fresh_matches" | jq -r --argjson now_epoch "$now_epoch" '
      (.[0].updated_at // .[0].created_at // "") as $ts
      | if ($ts | length) == 0 then "missing"
        else (try (($now_epoch - ($ts | fromdateiso8601)) | floor | tostring) catch "invalid")
        end
    ')
    if ! printf '%s' "$age_secs" | grep -Eq '^[0-9]+$' || [ "$age_secs" -lt "$min_age_secs" ]; then
      echo "ERROR: starter asset ${expected_name} (id=${asset_id}) may still have an active upload (age=${age_secs}s < ${min_age_secs}s); refusing deletion" >&2
      exit 1
    fi
    gh api -X DELETE "repos/${GITHUB_REPOSITORY}/releases/assets/${asset_id}"
    echo "deleted"
    return 0
  fi
  echo "ERROR: unexpected fresh asset state=${fresh_state} size=${fresh_size} for ${expected_name} (id=${asset_id}); refusing deletion" >&2
  exit 1
}

case "$cmd" in
  verify-tag)
    verify_tag
    ;;
  snapshot-assets)
    snapshot_assets "${2:-}" "${3:-}" "${4:-}"
    ;;
  verify-release)
    verify_release "${2:-}" "${3:-}"
    ;;
  upload-draft-asset)
    upload_draft_asset "${2:-}" "${3:-}"
    ;;
  cleanup-starter-asset)
    cleanup_starter_asset "${2:-}" "${3:-}" "${4:-}"
    ;;
  *)
    echo "Usage: bash verify-github-release.sh <verify-tag|snapshot-assets|verify-release|upload-draft-asset|cleanup-starter-asset> ..." >&2
    exit 2
    ;;
esac
