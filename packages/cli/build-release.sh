#!/usr/bin/env bash
set -euo pipefail

version=${1:-}
if [[ ! "$version" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]; then
  echo "Usage: bash build-release.sh <major.minor.patch>" >&2
  exit 2
fi

cd "$(dirname "$0")"
NHUB_BUILD_VERSION="$version" bash build-cloud-assets.sh
mkdir -p dist

assets=()
for os in linux darwin windows; do
  for arch in amd64 arm64; do
    ext=""
    if [[ "$os" == windows ]]; then
      ext=".exe"
    fi
    binary="nudocs-hub-$os-$arch$ext"
    compat="hub-$os-$arch$ext"
    CGO_ENABLED=0 GOOS="$os" GOARCH="$arch" go build -trimpath -tags cloudassets \
      -ldflags "-s -w -X main.version=$version" -o "dist/$binary" .
    cp "dist/$binary" "dist/$compat"
    assets+=("$binary" "$compat")
  done
done

cp ../../LICENSE ../../NOTICE dist/
cd dist
# Ship the runtime license and the union of modules linked on all target platforms.
# Read the exact toolchain and module sources used by the build, including indirect deps.
goroot=$(go env GOROOT)
goversion=$(go env GOVERSION)
modules=$(go version -m "${assets[@]}" | awk '$1 == "dep" { print $2, $3 }' | LC_ALL=C sort -u)
{
  printf 'NuDocs Hub CLI third-party notices\n\nGo runtime and standard library (%s)\n\n' "$goversion"
  cat "$goroot/LICENSE"
  while read -r module revision; do
    dir=$(go list -m -f '{{.Dir}}' "$module")
    test -s "$dir/LICENSE"
    printf '\n%s %s\n\n' "$module" "$revision"
    cat "$dir/LICENSE"
  done <<< "$modules"
  cat ../cloudassets/third-party-notices.txt
} > THIRD-PARTY-NOTICES.txt

# The installer, self-updater and bucket publisher expect a binary-only inventory.
if command -v sha256sum >/dev/null; then
  sha256sum "${assets[@]}" > SHA256SUMS
else
  shasum -a 256 "${assets[@]}" > SHA256SUMS
fi
