#!/usr/bin/env bash
# From a clean checkout, with the packageManager version of pnpm on PATH:
#   cd packages/cli
#   bash build-cloud-assets.sh && go build -tags cloudassets -o nhub .
# The release build invokes this once before cross-compiling all six targets.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
root=$PWD
work=$(mktemp -d "${TMPDIR:-/tmp}/nhub-cloud-build.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
work=$(cd "$work" && pwd -P)

# Do not consume the developer's dist, node_modules, .env, or repository credentials.
# Stage the workspace manifests, public sources and the two locked build inputs.
src="$work/source"
out="$work/runtime"
mkdir -p "$src" "$out/operator"
inputs=(
  LICENSE package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json
  apps/{web,hub}/{package.json,tsconfig.json,src}
  apps/web/{index.html,public,vite.config.ts}
  packages/{core,sandbox}/{package.json,tsconfig.json,src}
  packages/core/drizzle packages/cli/package.json
  skills/artifact-hub
  infra/vercel/{package.json,package-lock.json,blob.mjs,entry.mjs,helper.mjs,build.mjs}
  infra/cloudflare/{blob.mjs,entry.mjs,render.mjs,build.mjs}
)
COPYFILE_DISABLE=1 tar -cf - "${inputs[@]}" | tar -xf - -C "$src"
for file in packages/cli/operator/*.py; do
  case "${file##*/}" in test*) continue ;; esac
  test -f "$file" && test ! -L "$file" || exit 1
  cp "$file" "$out/operator/"
done
test -s "$out/operator/doctor.py"
mkdir "$out/fixtures"
cp packages/cli/fixtures/{v1,v2}.html "$out/fixtures/"

cd "$src"
pnpm install --frozen-lockfile --ignore-scripts
npm ci --prefix infra/vercel --ignore-scripts --no-audit --no-fund
pnpm build:web
node infra/vercel/build.mjs "$out/vercel-runtime"
node infra/cloudflare/build.mjs "$out/cloudflare-runtime"
node "$out/vercel-runtime/helper.cjs" schema | cmp - packages/core/drizzle/0000_init.sql
pnpm licenses list --prod --json > "$work/production.json"

# Include dot directories such as .vercel/output and .vc-config.json.
# Only regular output files are eligible. Normalize paths and timestamps.
python3 -B - "$work" <<'PY'
import json, re, sys, zipfile
from pathlib import Path

work = Path(sys.argv[1])
runtime = work / "runtime"
with zipfile.ZipFile(work / "runtime.zip", "x") as archive:
    for path in sorted(runtime.rglob("*")):
        if path.is_symlink():
            raise SystemExit("Refusing a symlink in the cloud runtime")
        if path.is_dir():
            continue
        name = path.relative_to(runtime).as_posix()
        if not path.is_file() or "node_modules" in path.parts or path.name.startswith(".env"):
            raise SystemExit("Unexpected file in the cloud runtime")
        content = path.read_bytes()
        if str(work).encode() in content:
            raise SystemExit("Build path leaked into " + name)
        info = zipfile.ZipInfo(name)
        info.external_attr = 0o100600 << 16
        archive.writestr(info, content, compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)

# Ship Vite's bundled web notices plus the locked production dependency
# inventories for the server and Vercel adapter. Deduplicate license texts.
groups = json.loads((work / "production.json").read_text())
packages = {Path(p) for group in groups.values() for item in group for p in item["paths"]}
vercel = Path("infra/vercel")
lock = json.loads((vercel / "package-lock.json").read_text())
packages.update(vercel / p for p in lock["packages"] if p)
notices = {}
for package in packages:
    meta = json.loads((package / "package.json").read_text())
    name, license_id = meta["name"], meta["license"]
    files = sorted(p for p in package.iterdir() if p.is_file() and re.match(r"^(licen[cs]e|notice|copying)(\.|$)", p.name, re.I))
    if not files:
        if license_id == "Apache-2.0":
            files = [Path("LICENSE")]
        elif name == "client-only" and license_id == "MIT":
            files = [Path("apps/web/node_modules/react/LICENSE")]
        elif name.startswith("@esbuild/") and license_id == "MIT":
            files = [Path("packages/sandbox/node_modules/esbuild/LICENSE.md")]
        elif license_id != "Unlicense":
            raise SystemExit("Missing third-party notice for " + name)
    body = "\n".join(p.read_text(errors="replace") for p in files) if files else "The Unlicense https://unlicense.org/"
    notices.setdefault(body, set()).add(f"{name} {meta['version']} ({license_id})")
with (work / "third-party-notices.txt").open("x") as output:
    print("\nNuDocs Hub cloud runtimes\n", file=output)
    print(Path("apps/web/dist/THIRD-PARTY-NOTICES.md").read_text(), file=output)
    for body, names in sorted(notices.items(), key=lambda entry: sorted(entry[1])):
        print("\n" + "\n".join(sorted(names)) + "\n\n" + body, file=output)
PY
dest="$root/packages/cli/cloudassets"
mkdir -p "$dest"
mv "$work/third-party-notices.txt" "$work/runtime.zip" "$dest/"
