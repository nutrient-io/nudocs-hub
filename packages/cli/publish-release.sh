#!/usr/bin/env bash
set -euo pipefail

version=${1:-}
assets_dir=${2:-}
version_pattern='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
if [[ ! "$version" =~ $version_pattern || ! -d "$assets_dir" ]]; then
  echo "Usage: bash publish-release.sh <major.minor.patch> <release-assets-directory>" >&2
  exit 2
fi
: "${CLI_RELEASE_BUCKET:?Set CLI_RELEASE_BUCKET to the Tigris release bucket}"
: "${AWS_ACCESS_KEY_ID:?Set the Tigris release publisher access key}"
: "${AWS_SECRET_ACCESS_KEY:?Set the Tigris release publisher secret key}"
export AWS_REQUEST_CHECKSUM_CALCULATION=when_required AWS_RESPONSE_CHECKSUM_VALIDATION=when_required

# Strictly parses a single UTF-8 RFC 8259 JSON object manifest matching the Hub's exact contract:
# <= 1,024 bytes, strict UTF-8 without BOM, no NaN/Infinity extensions, single object with
# canonical semver string `^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$`.
# Exits 0 with version on stdout, 2 on invalid manifest content, and any other nonzero status on
# parser runtime errors so callers never treat runtime failure as malformed JSON.
manifest_parser=""
parse_latest_manifest_version() {
  local manifest_file="$1"
  if [[ "$manifest_parser" == "python3" ]]; then
    python3 - "$manifest_file" <<'PY' 2>/dev/null
import json, re, sys
with open(sys.argv[1], "rb") as f:
    raw = f.read(1025)
if len(raw) == 0 or len(raw) > 1024 or raw.startswith(b"\xef\xbb\xbf"):
    sys.exit(2)
try:
    text = raw.decode("utf-8", errors="strict")
    def reject_const(c):
        raise ValueError(c)
    obj = json.loads(text, parse_constant=reject_const)
except Exception:
    sys.exit(2)
if not isinstance(obj, dict):
    sys.exit(2)
ver = obj.get("version")
if not isinstance(ver, str) or re.fullmatch(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)", ver) is None:
    sys.exit(2)
sys.stdout.write(ver)
PY
  elif [[ "$manifest_parser" == "node" ]]; then
    node -e '
      const fs = require("node:fs");
      const raw = fs.readFileSync(process.argv[1]);
      if (raw.length === 0 || raw.length > 1024) process.exit(2);
      let text;
      try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw); } catch { process.exit(2); }
      let obj;
      try { obj = JSON.parse(text); } catch { process.exit(2); }
      if (typeof obj !== "object" || obj === null || Array.isArray(obj) || typeof obj.version !== "string") process.exit(2);
      if (!/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(obj.version)) process.exit(2);
      process.stdout.write(obj.version);
    ' "$manifest_file" 2>/dev/null
  else
    echo "Error: python3 or node is required to validate CLI release manifests" >&2
    return 1
  fi
}

script_dir=$(cd -- "$(dirname -- "$0")" && pwd)
verified_assets_file=""
if [[ -n "${CLI_RELEASE_ID:-}" || -n "${CLI_RELEASE_BUILD_SHA:-}" || -n "${CLI_RELEASE_VERIFIED_ASSETS_FILE:-}" ]]; then
  : "${CLI_RELEASE_ID:?Set CLI_RELEASE_ID when GitHub release verification is enabled}"
  : "${CLI_RELEASE_BUILD_SHA:?Set CLI_RELEASE_BUILD_SHA when GitHub release verification is enabled}"
  : "${CLI_RELEASE_VERIFIED_ASSETS_FILE:?Set CLI_RELEASE_VERIFIED_ASSETS_FILE when GitHub release verification is enabled}"
  : "${GITHUB_REPOSITORY:?Set GITHUB_REPOSITORY when GitHub release verification is enabled}"
  : "${GITHUB_REF_NAME:?Set GITHUB_REF_NAME when GitHub release verification is enabled}"
  case "$CLI_RELEASE_VERIFIED_ASSETS_FILE" in
    /*) verified_assets_file="$CLI_RELEASE_VERIFIED_ASSETS_FILE" ;;
    *) verified_assets_file="$(pwd)/$CLI_RELEASE_VERIFIED_ASSETS_FILE" ;;
  esac
  if [[ ! -f "$verified_assets_file" ]]; then
    echo "Missing verified assets snapshot file: $verified_assets_file" >&2
    exit 1
  fi
fi

temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT

# Probe that a strict UTF-8 / RFC 8259 JSON runtime can ACTUALLY execute our manifest validator
# BEFORE staging or writing any S3 objects (e.g. catches broken PYTHONHOME and falls back to node).
printf '{"version":"1.0.0"}' > "$temp/parser-probe-ok.json"
printf '{"version":"01.0.0"}' > "$temp/parser-probe-bad.json"
for candidate in python3 node; do
  if command -v "$candidate" >/dev/null 2>&1; then
    manifest_parser="$candidate"
    probe_out=$(parse_latest_manifest_version "$temp/parser-probe-ok.json") || probe_out=""
    probe_bad_status=0
    parse_latest_manifest_version "$temp/parser-probe-bad.json" >/dev/null || probe_bad_status=$?
    if [[ "$probe_out" == "1.0.0" && "$probe_bad_status" -eq 2 ]]; then
      break
    fi
    manifest_parser=""
  fi
done
if [[ -z "$manifest_parser" ]]; then
  echo "Error: a working python3 or node runtime is required to validate CLI release manifests" >&2
  exit 1
fi
cd "$assets_dir"
assets=(
  nudocs-hub-{linux,darwin}-{amd64,arm64}
  nudocs-hub-windows-{amd64,arm64}.exe
  hub-{linux,darwin}-{amd64,arm64}
  hub-windows-{amd64,arm64}.exe
)
# Match Go CLI `maxUpdateBytes` (64 MiB) and Hub discovery's `MAX_CLI_RELEASE_BINARY_BYTES`.
max_binary_bytes=$((64 * 1024 * 1024))
for asset in "${assets[@]}"; do
  if [[ ! -f "$asset" ]]; then
    echo "Missing required CLI release binary: $asset" >&2
    exit 1
  fi
  asset_size=$(wc -c < "$asset" | tr -d '[:space:]')
  if [[ ! "$asset_size" =~ ^[0-9]+$ || "$asset_size" -le 0 || "$asset_size" -gt "$max_binary_bytes" ]]; then
    echo "Refusing to publish $asset: size ${asset_size} bytes outside valid range (1..${max_binary_bytes})" >&2
    exit 1
  fi
done
if command -v sha256sum >/dev/null 2>&1; then
  sha256sum "${assets[@]}" > "$temp/actual"
else
  shasum -a 256 "${assets[@]}" > "$temp/actual"
fi
# GitHub release assets use this order, but accept a checksum file in any order.
diff -u <(sort SHA256SUMS) <(sort "$temp/actual")

if command -v sha256sum >/dev/null 2>&1; then
  sums_hash=$(sort "$temp/actual" | sha256sum | awk '{print $1}')
else
  sums_hash=$(sort "$temp/actual" | shasum -a 256 | awk '{print $1}')
fi
build_id="$sums_hash"
if [[ -n "${CLI_RELEASE_BUILD_SHA:-}" ]]; then
  if [[ ! "$CLI_RELEASE_BUILD_SHA" =~ ^[0-9a-f]{40,64}$ ]]; then
    echo "Invalid CLI_RELEASE_BUILD_SHA: $CLI_RELEASE_BUILD_SHA" >&2
    exit 1
  fi
  build_id="${CLI_RELEASE_BUILD_SHA}-${sums_hash:0:16}"
fi
staging_prefix="builds/$version/$build_id"

s3() {
  aws --no-cli-pager --endpoint-url https://t3.storage.dev --region auto s3api "$@" --bucket "$CLI_RELEASE_BUCKET"
}

# Stage every binary and SHA256SUMS under a build-specific prefix so failed verification never
# exposes unverified pinned downloads or blocks a corrected retry for the same version.
for asset in "${assets[@]}" SHA256SUMS; do
  key="$staging_prefix/$asset"
  if ! s3 put-object --key "$key" --body "$asset" --if-none-match '*' > /dev/null; then
    # A previous attempt of this exact build may already have staged this object.
    s3 get-object --key "$key" "$temp/existing" > /dev/null
    cmp "$asset" "$temp/existing"
  fi
done

# Never shadow an already-published legacy flat release (`<version>/<asset>`) by writing a
# manifest pointing to differing bytes at the same immutable `/v/<version>/<asset>` URL.
for asset in "${assets[@]}" SHA256SUMS; do
  legacy_key="$version/$asset"
  if s3 get-object --key "$legacy_key" "$temp/legacy-existing" > /dev/null 2>"$temp/legacy-error"; then
    if ! cmp -s "$asset" "$temp/legacy-existing"; then
      echo "Refusing to publish manifest for $version: existing legacy flat object $legacy_key has different bytes" >&2
      exit 1
    fi
  elif ! grep -Eq '\(NoSuchKey\)|\(404\)' "$temp/legacy-error"; then
    cat "$temp/legacy-error" >&2
    exit 1
  fi
done

# Revalidate the remote GitHub tag SHA, published release state, and verified asset IDs AFTER the
# legacy flat-object scan and IMMEDIATELY BEFORE committing `$version/manifest.json` so a release
# withdrawn during uploads or legacy checks never goes live. New releases are served exclusively
# via `$version/manifest.json` -> `builds/$version/$build_id/*` (no flat mirrors are written), so
# an aborted attempt never leaks public flat objects or blocks a corrected retry with new bytes.
if [[ -n "$verified_assets_file" ]]; then
  bash "$script_dir/verify-github-release.sh" verify-release false "$verified_assets_file"
fi

jq -n --arg version "$version" --arg prefix "$staging_prefix" '{version: $version, prefix: $prefix}' > "$temp/version-manifest"
version_manifest_key="$version/manifest.json"
if ! s3 put-object --key "$version_manifest_key" --body "$temp/version-manifest" --content-type application/json \
  --if-none-match '*' > /dev/null; then
  s3 get-object --key "$version_manifest_key" "$temp/existing-manifest" > /dev/null
  cmp "$temp/version-manifest" "$temp/existing-manifest"
fi

# Promote the manifest-aware `latest-v2.json` pointer (leaving legacy `latest.json` untouched).
# Compare against BOTH `latest-v2.json` and legacy `latest.json` so publishing a lower maintenance
# version (e.g. 2.13.0 when legacy `latest.json` is already 3.0.0) never moves fresh installs backwards.
# Defer any legacy early-exit until after validating any existing `latest-v2.json` so a malformed
# v2 pointer (which causes Hub discovery 503s) always fails loudly instead of exiting 0.
legacy_skip_promotion=""
if s3 get-object --key latest.json "$temp/legacy-latest" > /dev/null 2>"$temp/legacy-latest-error"; then
  legacy_parse_status=0
  legacy_previous=$(parse_latest_manifest_version "$temp/legacy-latest") || legacy_parse_status=$?
  if [[ $legacy_parse_status -eq 0 ]]; then
    if [[ $(printf '%s\n' "$version" "$legacy_previous" | sort -V | tail -n 1) == "$legacy_previous" && "$version" != "$legacy_previous" ]]; then
      legacy_skip_promotion="$legacy_previous"
    fi
  elif [[ $legacy_parse_status -eq 2 ]]; then
    echo "Warning: ignoring malformed legacy latest.json while promoting latest-v2.json" >&2
  else
    echo "Error: failed to validate legacy latest.json (parser exit $legacy_parse_status)" >&2
    exit 1
  fi
elif ! grep -Eq '\(NoSuchKey\)|\(404\)' "$temp/legacy-latest-error"; then
  cat "$temp/legacy-latest-error" >&2
  exit 1
fi

jq -n --arg version "$version" '{version: $version}' > "$temp/latest"
for attempt in {1..5}; do
  if etag=$(s3 get-object --key latest-v2.json --query ETag --output text "$temp/previous" 2>"$temp/error"); then
    if ! previous=$(parse_latest_manifest_version "$temp/previous"); then
      echo "Invalid version in the existing CLI release manifest" >&2
      exit 1
    fi
    if [[ -n "$legacy_skip_promotion" ]]; then
      echo "Latest CLI release already points to $legacy_skip_promotion (via latest.json)"
      exit 0
    fi
    if [[ $(printf '%s\n' "$version" "$previous" | sort -V | tail -n 1) == "$previous" ]]; then
      echo "Latest CLI release already points to $previous"
      exit 0
    fi
    condition=(--if-match "$etag")
  elif grep -Eq '\(NoSuchKey\)|\(404\)' "$temp/error"; then
    if [[ -n "$legacy_skip_promotion" ]]; then
      echo "Latest CLI release already points to $legacy_skip_promotion (via latest.json)"
      exit 0
    fi
    condition=(--if-none-match '*')
  else
    cat "$temp/error" >&2
    exit 1
  fi
  # Revalidate the remote GitHub tag SHA, published release state, and verified asset IDs
  # immediately before each conditional pointer write so a moved/deleted tag or replaced release
  # asset during object uploads or retry backoff can never promote latest-v2.json.
  if [[ -n "$verified_assets_file" ]]; then
    bash "$script_dir/verify-github-release.sh" verify-release false "$verified_assets_file"
  fi
  if s3 put-object --key latest-v2.json --body "$temp/latest" --content-type application/json \
    "${condition[@]}" > /dev/null; then
    echo "Latest CLI release now points to $version"
    exit 0
  fi
  sleep "$attempt"
done
echo "Could not update the latest CLI release manifest" >&2
exit 1
