#!/usr/bin/env sh
# Standalone installer for the NuDocs Hub CLI (`nudocs-hub` + short alias `nhub`).
#
# Usage:
#   curl -q --proto '=https' --proto-redir '=https' -fsSL https://raw.githubusercontent.com/nutrient-io/nudocs-hub/cli-v0.1.2/packages/cli/install.sh | NUDOCS_HUB_VERSION=0.1.2 sh
#   NUDOCS_HUB_VERSION=0.1.2 NUDOCS_HUB_REPO=nutrient-io/nudocs-hub sh install.sh
#
# Verifies the downloaded binary against SHA256SUMS before installing.

set -eu

REPO="${NUDOCS_HUB_REPO:-nutrient-io/nudocs-hub}"
INSTALL_DIR="${NUDOCS_HUB_INSTALL_DIR:-$HOME/.local/bin}"
VERSION="${NUDOCS_HUB_VERSION:-latest}"

uname_s=$(uname -s)
uname_m=$(uname -m)

case "$uname_s" in
  Darwin) OS="darwin" ;;
  Linux)  OS="linux" ;;
  *)
    echo "Unsupported OS: $uname_s (use Windows binary from GitHub Releases)" >&2
    exit 1
    ;;
esac

case "$uname_m" in
  x86_64|amd64)  ARCH="amd64" ;;
  arm64|aarch64) ARCH="arm64" ;;
  *)
    echo "Unsupported architecture: $uname_m" >&2
    exit 1
    ;;
esac

PRIMARY_ASSET="nudocs-hub-${OS}-${ARCH}"
LEGACY_ASSET="hub-${OS}-${ARCH}"
API_BASE="${NUDOCS_HUB_API_BASE:-https://api.github.com}"
DOWNLOAD_BASE="${NUDOCS_HUB_DOWNLOAD_BASE:-https://github.com}"

validate_url_policy() {
  label="$1"
  url="$2"
  LC_ALL=C awk -v u="$url" '
    BEGIN {
      if (u == "" || u ~ /[[:space:]]/ || u ~ /[\001-\037\177]/) exit 1
      if (u ~ /^https:\/\//) {
        scheme = "https"
        rest = substr(u, 9)
      } else if (u ~ /^http:\/\//) {
        scheme = "http"
        rest = substr(u, 8)
      } else {
        exit 1
      }
      slash = index(rest, "/")
      q = index(rest, "?")
      h = index(rest, "#")
      cut = length(rest) + 1
      if (slash > 0 && slash < cut) cut = slash
      if (q > 0 && q < cut) cut = q
      if (h > 0 && h < cut) cut = h
      auth = substr(rest, 1, cut - 1)
      if (auth == "" || index(auth, "@") > 0) exit 1
      if (scheme == "https") {
        if (auth ~ /^\[/) {
          if (auth !~ /^\[[0-9A-Fa-f:.]+\](:[0-9]+)?$/) exit 1
        } else {
          if (auth !~ /^[A-Za-z0-9.-]+(:[0-9]+)?$/) exit 1
        }
        colon = match(auth, /:[0-9]+$/)
        if (colon > 0) {
          port = substr(auth, colon + 1) + 0
          if (port < 1 || port > 65535) exit 1
        }
        exit 0
      }
      # Plain http:// is allowed ONLY for exact loopback host[:port] test fixtures (never userinfo or non-loopback).
      port_str = ""
      if (auth ~ /^\[::1\](:[0-9]+)?$/) {
        if (length(auth) > 5) port_str = substr(auth, 7)
      } else if (auth ~ /^(localhost|127\.0\.0\.1)(:[0-9]+)?$/) {
        colon = index(auth, ":")
        if (colon > 0) port_str = substr(auth, colon + 1)
      } else {
        exit 1
      }
      if (port_str != "") {
        if (port_str !~ /^[0-9]+$/) exit 1
        port = port_str + 0
        if (port < 1 || port > 65535) exit 1
      }
      exit 0
    }
  ' || {
    echo "Error: ${label} must use https:// without userinfo (plain http:// is allowed only for exact loopback host[:port] test fixtures)" >&2
    return 1
  }
}

validate_url_policy "NUDOCS_HUB_API_BASE" "$API_BASE"
validate_url_policy "NUDOCS_HUB_DOWNLOAD_BASE" "$DOWNLOAD_BASE"

TMP_DIR=$(mktemp -d)
trap 'rm -rf "$TMP_DIR"' EXIT INT TERM

# Fetches a URL to an output file and prints the final HTTP status code.
# Always saves response headers to `${TMP_DIR}/last-headers.tmp` (for Link pagination inspection).
# Optional 4th arg `max_bytes` enforces an in-flight byte budget (including chunked responses)
# and an overall transfer timeout (`NUDOCS_HUB_CURL_MAX_TIME`, default 120s).
# HTTPS URLs enforce --proto '=https' --proto-redir '=https'.
# Loopback HTTP URLs validate every redirect hop independently so a loopback fixture can never
# redirect to plain HTTP on a non-loopback host.
fetch_to_file() {
  cur_url="$1"
  out_file="$2"
  extra_header="${3:-}"
  max_bytes="${4:-}"
  max_time="${NUDOCS_HUB_CURL_MAX_TIME:-120}"
  hdr_file="${TMP_DIR}/last-headers.tmp"
  validate_url_policy "fetch URL" "$cur_url" || return 1

  run_curl_once() {
    req_url="$1"
    proto_mode="$2"
    rm -f "$hdr_file" "$out_file"
    if [ -n "$max_bytes" ]; then
      case "$max_bytes" in
        ''|0*|*[!0-9]*)
          echo "Error: max_bytes must be a positive base-10 integer" >&2
          return 1
          ;;
      esac
      cap=$((max_bytes + 1))
      curl_rc_file="${TMP_DIR}/curl-rc.tmp"
      rm -f "$curl_rc_file"
      if [ "$proto_mode" = "https" ]; then
        (
          rc=0
          if [ -n "$extra_header" ]; then
            curl -q --proto '=https' --proto-redir '=https' --connect-timeout 10 --max-time "$max_time" \
              --max-filesize "$max_bytes" -sSL -D "$hdr_file" -H "$extra_header" "$req_url" || rc=$?
          else
            curl -q --proto '=https' --proto-redir '=https' --connect-timeout 10 --max-time "$max_time" \
              --max-filesize "$max_bytes" -sSL -D "$hdr_file" "$req_url" || rc=$?
          fi
          printf '%s' "$rc" > "$curl_rc_file"
        ) | head -c "$cap" > "$out_file"
      else
        (
          rc=0
          if [ -n "$extra_header" ]; then
            curl -q --proto '=http' --max-redirs 0 --connect-timeout 10 --max-time "$max_time" \
              --max-filesize "$max_bytes" -sS -D "$hdr_file" -H "$extra_header" "$req_url" || rc=$?
          else
            curl -q --proto '=http' --max-redirs 0 --connect-timeout 10 --max-time "$max_time" \
              --max-filesize "$max_bytes" -sS -D "$hdr_file" "$req_url" || rc=$?
          fi
          printf '%s' "$rc" > "$curl_rc_file"
        ) | head -c "$cap" > "$out_file"
      fi
      curl_rc=$(cat "$curl_rc_file" 2>/dev/null || printf '1')
      got_bytes=$(wc -c < "$out_file" | tr -d '[:space:]')
      if [ "${got_bytes:-0}" -gt "$max_bytes" ]; then
        echo "Error: response from ${req_url} exceeded ${max_bytes}-byte limit" >&2
        return 1
      fi
      if [ "$curl_rc" != "0" ] || [ ! -s "$hdr_file" ]; then
        return 1
      fi
      LC_ALL=C awk '
        { sub(/\r$/, "") }
        /^HTTP\// { code = $2 }
        END { if (code == "") exit 1; print code }
      ' "$hdr_file"
      return $?
    fi

    if [ "$proto_mode" = "https" ]; then
      if [ -n "$extra_header" ]; then
        curl -q --proto '=https' --proto-redir '=https' --connect-timeout 10 --max-time "$max_time" \
          -sSL -D "$hdr_file" -H "$extra_header" -w '%{http_code}' -o "$out_file" "$req_url"
      else
        curl -q --proto '=https' --proto-redir '=https' --connect-timeout 10 --max-time "$max_time" \
          -sSL -D "$hdr_file" -w '%{http_code}' -o "$out_file" "$req_url"
      fi
    else
      if [ -n "$extra_header" ]; then
        curl -q --proto '=http' --max-redirs 0 --connect-timeout 10 --max-time "$max_time" \
          -sS -D "$hdr_file" -H "$extra_header" -w '%{http_code}' -o "$out_file" "$req_url"
      else
        curl -q --proto '=http' --max-redirs 0 --connect-timeout 10 --max-time "$max_time" \
          -sS -D "$hdr_file" -w '%{http_code}' -o "$out_file" "$req_url"
      fi
    fi
  }

  hop=0
  while [ "$hop" -le 5 ]; do
    case "$cur_url" in
      https://*)
        run_curl_once "$cur_url" "https"
        return $?
        ;;
      http://*)
        code=$(run_curl_once "$cur_url" "http") || return $?
        case "$code" in
          301|302|303|307|308)
            loc=$(LC_ALL=C awk '
              BEGIN { loc = "" }
              {
                sub(/\r$/, "")
                low = tolower($0)
                if (low ~ /^location:[ \t]*/) {
                  sub(/^[^:]*:[ \t]*/, "")
                  loc = $0
                }
              }
              END { print loc }
            ' "$hdr_file")
            if [ -z "$loc" ]; then
              echo "Error: redirect ${code} from ${cur_url} missing Location header" >&2
              return 1
            fi
            case "$loc" in
              https://*|http://*)
                next_url="$loc"
                ;;
              //*)
                next_url="http:${loc}"
                ;;
              /*)
                origin=$(LC_ALL=C awk -v u="$cur_url" '
                  BEGIN {
                    rest = substr(u, 8)
                    slash = index(rest, "/")
                    if (slash > 0) print "http://" substr(rest, 1, slash - 1)
                    else print "http://" rest
                  }
                ')
                next_url="${origin}${loc}"
                ;;
              *)
                echo "Error: unsupported relative redirect Location: ${loc}" >&2
                return 1
                ;;
            esac
            validate_url_policy "redirect target" "$next_url" || return 1
            cur_url="$next_url"
            hop=$((hop + 1))
            ;;
          *)
            printf '%s' "$code"
            return 0
            ;;
        esac
        ;;
      *)
        echo "Error: unsupported URL scheme: ${cur_url}" >&2
        return 1
        ;;
    esac
  done
  echo "Error: too many redirects fetching ${1}" >&2
  return 1
}

# Compares two canonical cli-v<major>.<minor>.<patch> tags by digit count then lexicographically
# (exact arbitrary-precision comparison matching packages/cli/self_update.go, never float/Number).
pick_greater_cli_tag() {
  a="$1"
  b="$2"
  if [ -z "$a" ]; then
    printf '%s\n' "$b"
    return 0
  fi
  if [ -z "$b" ]; then
    printf '%s\n' "$a"
    return 0
  fi
  LC_ALL=C awk -v a="$a" -v b="$b" '
    BEGIN {
      va = substr(a, 6)
      vb = substr(b, 6)
      split(va, pa, ".")
      split(vb, pb, ".")
      for (i = 1; i <= 3; i++) {
        la = length(pa[i])
        lb = length(pb[i])
        if (la != lb) {
          print (la > lb ? a : b)
          exit 0
        }
        # Prefix with a non-numeric character so awk performs strict byte/lexicographic comparison
        # under LC_ALL=C rather than numeric-string float64 coercion on >2^53 integers.
        sa = "v" pa[i]
        sb = "v" pb[i]
        if (sa != sb) {
          print (sa > sb ? a : b)
          exit 0
        }
      }
      print a
    }
  '
}

has_next_page_link() {
  hdr_file="$1"
  [ -f "$hdr_file" ] || return 1
  LC_ALL=C awk '
    {
      sub(/\r$/, "")
      low = tolower($0)
      if (low ~ /^link:[ \t]*/ && low ~ /;[ \t]*rel="?next"?([ \t,;]|$)/) {
        found = 1
      }
    }
    END { exit(found ? 0 : 1) }
  ' "$hdr_file"
}

resolve_latest_cli_tag() {
  max_releases_bytes="${NUDOCS_HUB_MAX_RELEASES_JSON_BYTES:-2097152}"
  case "$max_releases_bytes" in
    ''|0*|*[!0-9]*)
      echo "Error: NUDOCS_HUB_MAX_RELEASES_JSON_BYTES must be a positive base-10 integer without leading zeros" >&2
      return 1
      ;;
  esac
  page=1
  best_tag=""
  exhausted=0
  while [ "$page" -le 10 ]; do
    api_out="${TMP_DIR}/releases-page-${page}.json"
    http_code=$(fetch_to_file "${API_BASE}/repos/${REPO}/releases?per_page=100&page=${page}" "$api_out" "Accept: application/vnd.github+json" "$max_releases_bytes") || {
      echo "Error: failed to query GitHub Releases API for ${REPO}" >&2
      return 1
    }
    if [ "$http_code" != "200" ]; then
      echo "Error: failed to query GitHub Releases API for ${REPO} (HTTP ${http_code})" >&2
      return 1
    fi
    if command -v jq >/dev/null 2>&1; then
      count=$(jq 'if type == "array" then length else error("not array") end' "$api_out") || {
        echo "Error: invalid JSON from GitHub Releases API" >&2
        return 1
      }
      page_best=$(jq -r '
        [ .[]
          | select(type == "object" and .draft == false and .prerelease == false and (.tag_name | type == "string"))
          | .tag_name
          | select(test("^cli-v(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)$"))
        ]
        | max_by(ltrimstr("cli-v") | split(".") | map([length, .])) // ""
      ' "$api_out") || {
        echo "Error: invalid JSON from GitHub Releases API" >&2
        return 1
      }
    elif command -v python3 >/dev/null 2>&1; then
      parsed=$(python3 -c '
import json, re, sys
items = json.load(sys.stdin)
if not isinstance(items, list):
    sys.exit(2)
rx = re.compile(r"^cli-v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$")
best_key = None
best_tag = ""
for r in items:
    if isinstance(r, dict) and r.get("draft") is False and r.get("prerelease") is False:
        t = r.get("tag_name")
        if isinstance(t, str):
            m = rx.match(t)
            if m:
                key = tuple((len(p), p) for p in (m.group(1), m.group(2), m.group(3)))
                if best_key is None or key > best_key:
                    best_key = key
                    best_tag = t
print(f"{len(items)}\t{best_tag}")
' < "$api_out") || {
        echo "Error: invalid JSON from GitHub Releases API" >&2
        return 1
      }
      count=$(printf '%s' "$parsed" | cut -f1)
      page_best=$(printf '%s' "$parsed" | cut -f2)
    elif command -v node >/dev/null 2>&1; then
      parsed=$(node -e '
const items = JSON.parse(require("fs").readFileSync(0, "utf8"));
if (!Array.isArray(items)) process.exit(2);
const rx = /^cli-v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const cmpParts = (a, b) => {
  for (let i = 0; i < 3; i++) {
    if (a[i].length !== b[i].length) return a[i].length - b[i].length;
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
};
let bestParts = null;
let bestTag = "";
for (const r of items) {
  if (!r || typeof r !== "object" || r.draft !== false || r.prerelease !== false || typeof r.tag_name !== "string") continue;
  const m = rx.exec(r.tag_name);
  if (!m) continue;
  const parts = [m[1], m[2], m[3]];
  if (!bestParts || cmpParts(parts, bestParts) > 0) {
    bestParts = parts;
    bestTag = r.tag_name;
  }
}
console.log(`${items.length}\t${bestTag}`);
' < "$api_out") || {
        echo "Error: invalid JSON from GitHub Releases API" >&2
        return 1
      }
      count=$(printf '%s' "$parsed" | cut -f1)
      page_best=$(printf '%s' "$parsed" | cut -f2)
    else
      echo "Error: jq, python3, or node is required to resolve the latest cli-v* release; pass NUDOCS_HUB_VERSION=<version> to pin explicitly" >&2
      return 1
    fi
    if [ -n "$page_best" ]; then
      best_tag=$(pick_greater_cli_tag "$best_tag" "$page_best")
    fi
    if ! has_next_page_link "${TMP_DIR}/last-headers.tmp"; then
      exhausted=1
      break
    fi
    page=$((page + 1))
  done
  if [ "$exhausted" -ne 1 ]; then
    echo "Error: GitHub Releases API exceeded 10 pages without exhausting releases for ${REPO}; pass NUDOCS_HUB_VERSION=<version> to pin explicitly" >&2
    return 1
  fi
  if [ -n "$best_tag" ]; then
    printf '%s\n' "$best_tag"
    return 0
  fi
  echo "Error: no published stable cli-v<major>.<minor>.<patch> release found in ${REPO}" >&2
  return 1
}

if [ "$VERSION" = "latest" ]; then
  TAG=$(resolve_latest_cli_tag)
  BASE_URL="${DOWNLOAD_BASE}/${REPO}/releases/download/${TAG}"
else
  TAG="cli-v${VERSION#cli-v}"
  BASE_URL="${DOWNLOAD_BASE}/${REPO}/releases/download/${TAG}"
fi

echo "Fetching SHA256SUMS from ${BASE_URL}..."
SUMS_CODE=$(fetch_to_file "${BASE_URL}/SHA256SUMS" "${TMP_DIR}/SHA256SUMS" "" "4096") || {
  echo "Error: failed to fetch SHA256SUMS from ${BASE_URL}" >&2
  exit 1
}
if [ "$SUMS_CODE" != "200" ]; then
  echo "Error: failed to fetch SHA256SUMS from ${BASE_URL} (HTTP ${SUMS_CODE})" >&2
  exit 1
fi

# Enforce the same 4 KiB metadata bound and NUL-byte rejection as Hub and the Go updater BEFORE
# passing SHA256SUMS to awk (macOS /usr/bin/awk truncates lines at NUL bytes).
SUMS_BYTES=$(wc -c < "${TMP_DIR}/SHA256SUMS" | tr -d '[:space:]')
if [ -z "$SUMS_BYTES" ] || [ "$SUMS_BYTES" -lt 1 ] || [ "$SUMS_BYTES" -gt 4096 ]; then
  echo "Error: SHA256SUMS size (${SUMS_BYTES:-0} bytes) must be between 1 and 4096 bytes" >&2
  exit 1
fi
SUMS_NO_NUL_BYTES=$(LC_ALL=C tr -d '\000' < "${TMP_DIR}/SHA256SUMS" | wc -c | tr -d '[:space:]')
if [ "$SUMS_NO_NUL_BYTES" != "$SUMS_BYTES" ]; then
  echo "Error: SHA256SUMS contains forbidden NUL bytes" >&2
  exit 1
fi

# Validate the ENTIRE SHA256SUMS file once under LC_ALL=C (mawk-safe: no {64} regex interval),
# enforcing the shared byte grammar with Hub and Go updater:
# - no UTF-8 BOM, optional single trailing \r, blank lines contain only ASCII space/tab
# - `<64-lowercase-hex> [ *]<printable-ASCII-filename-without-slashes>`
# - global filename uniqueness across the entire manifest
lookup_checksum() {
  target="$1"
  LC_ALL=C awk -v f="$target" '
    {
      sub(/\r$/, "")
    }
    /^[ \t]*$/ { next }
    {
      if (length($0) < 67) exit 2
      digest = substr($0, 1, 64)
      sep = substr($0, 65, 2)
      name = substr($0, 67)
      if (length(digest) != 64 || digest !~ /^[0-9a-f]+$/) exit 2
      if (sep != "  " && sep != " *") exit 2
      if (name == "" || name !~ /^[\041-\176]+$/ || name ~ /[\/\\]/) exit 2
      if (seen[name]++) exit 3
      if (name == f) found = digest
    }
    END {
      if (found != "") print found
    }
  ' "${TMP_DIR}/SHA256SUMS"
}

PRIMARY_EXPECTED=$(lookup_checksum "$PRIMARY_ASSET") || {
  echo "Error: SHA256SUMS is malformed or contains duplicate entries" >&2
  exit 1
}
LEGACY_EXPECTED=$(lookup_checksum "$LEGACY_ASSET") || {
  echo "Error: SHA256SUMS is malformed or contains duplicate entries" >&2
  exit 1
}

if [ -z "$PRIMARY_EXPECTED" ] && [ -z "$LEGACY_EXPECTED" ]; then
  echo "Error: checksum for ${PRIMARY_ASSET} (or ${LEGACY_ASSET}) not found in SHA256SUMS" >&2
  exit 1
fi

MAX_BINARY_BYTES="${NUDOCS_HUB_MAX_BINARY_BYTES:-67108864}"
case "$MAX_BINARY_BYTES" in
  ''|0*|*[!0-9]*)
    echo "Error: NUDOCS_HUB_MAX_BINARY_BYTES must be a positive base-10 integer without leading zeros" >&2
    exit 1
    ;;
esac
ASSET=""
EXPECTED=""
if [ -n "$PRIMARY_EXPECTED" ]; then
  echo "Downloading ${PRIMARY_ASSET} from ${BASE_URL}..."
  HTTP_CODE=$(fetch_to_file "${BASE_URL}/${PRIMARY_ASSET}" "${TMP_DIR}/${PRIMARY_ASSET}" "" "$MAX_BINARY_BYTES" || printf '000')
  if [ "$HTTP_CODE" = "200" ]; then
    ASSET="$PRIMARY_ASSET"
    EXPECTED="$PRIMARY_EXPECTED"
  elif [ "$HTTP_CODE" = "404" ] && [ -n "$LEGACY_EXPECTED" ]; then
    rm -f "${TMP_DIR}/${PRIMARY_ASSET}"
    echo "${PRIMARY_ASSET} not found on release; falling back to ${LEGACY_ASSET}..."
  else
    echo "Error: failed to download ${PRIMARY_ASSET} (HTTP ${HTTP_CODE})" >&2
    exit 1
  fi
fi

if [ -z "$ASSET" ] && [ -n "$LEGACY_EXPECTED" ]; then
  echo "Downloading ${LEGACY_ASSET} from ${BASE_URL}..."
  LEGACY_CODE=$(fetch_to_file "${BASE_URL}/${LEGACY_ASSET}" "${TMP_DIR}/${LEGACY_ASSET}" "" "$MAX_BINARY_BYTES") || {
    echo "Error: failed to download ${LEGACY_ASSET}" >&2
    exit 1
  }
  if [ "$LEGACY_CODE" != "200" ]; then
    echo "Error: failed to download ${LEGACY_ASSET} (HTTP ${LEGACY_CODE})" >&2
    exit 1
  fi
  ASSET="$LEGACY_ASSET"
  EXPECTED="$LEGACY_EXPECTED"
fi

FILE_SIZE=$(wc -c < "${TMP_DIR}/${ASSET}" | tr -d '[:space:]')
case "$FILE_SIZE" in
  ''|*[!0-9]*)
    echo "Error: could not determine size of downloaded ${ASSET}" >&2
    exit 1
    ;;
esac
if [ "$FILE_SIZE" -lt 1 ] || [ "$FILE_SIZE" -gt "$MAX_BINARY_BYTES" ]; then
  echo "Error: downloaded ${ASSET} has invalid size (${FILE_SIZE} bytes; expected 1..${MAX_BINARY_BYTES})" >&2
  exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL=$(sha256sum "${TMP_DIR}/${ASSET}" | awk '{ print $1 }')
elif command -v shasum >/dev/null 2>&1; then
  ACTUAL=$(shasum -a 256 "${TMP_DIR}/${ASSET}" | awk '{ print $1 }')
else
  echo "Error: neither sha256sum nor shasum found to verify download integrity" >&2
  exit 1
fi

if [ "$EXPECTED" != "$ACTUAL" ]; then
  echo "Error: SHA-256 mismatch for ${ASSET} (expected ${EXPECTED}, got ${ACTUAL})" >&2
  exit 1
fi

mkdir -p "$INSTALL_DIR"
for target_path in "${INSTALL_DIR}/nudocs-hub" "${INSTALL_DIR}/nhub"; do
  if [ -d "$target_path" ]; then
    echo "Error: cannot install because ${target_path} already exists as a directory" >&2
    exit 1
  fi
done
install -m 755 "${TMP_DIR}/${ASSET}" "${INSTALL_DIR}/nudocs-hub"
ln -sf "nudocs-hub" "${INSTALL_DIR}/nhub"

if [ "$OS" = "darwin" ] && command -v xattr >/dev/null 2>&1; then
  xattr -c "${INSTALL_DIR}/nudocs-hub" 2>/dev/null || true
fi

echo "Installed nudocs-hub (and alias nhub) to ${INSTALL_DIR}"
case ":$PATH:" in
  *":${INSTALL_DIR}:"*) ;;
  *)
    echo "Add ${INSTALL_DIR} to your PATH, e.g.:"
    echo "  export PATH=\"${INSTALL_DIR}:\$PATH\""
    ;;
esac
echo "Next: nhub login --url https://hub.yourdomain.com"
echo "  (or for the local Docker quickstart: nhub login --url http://hub.localhost:8080)"
