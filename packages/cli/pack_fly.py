"""Generate the reviewable Fly build inputs from the exact public Hub base."""
from difflib import SequenceMatcher
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import re
import subprocess
import sys

CLI = Path(__file__).resolve().parent
ROOT = CLI.parents[1]
SOURCE = Path("apps/hub/src")
ASSETS = CLI / "flyassets"
INPUTS = [
    "Dockerfile", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.base.json",
    "apps/hub/package.json", "apps/web/package.json", "apps/web/src", "apps/web/public",
    "apps/web/index.html", "apps/web/tsconfig.json", "apps/web/vite.config.ts",
    "packages/cli/package.json", "packages/core/package.json", "packages/core/src",
    "packages/core/drizzle", "packages/sandbox/package.json", "packages/sandbox/src",
    "packages/sandbox/tsconfig.json",
]


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT)


def dependencies(base, release):
    # The fly image supplies these bytes. Development may move ahead of
    # the image, while a published CLI must match it exactly.
    files = sorted(git("ls-tree", "-r", "--name-only", "-z", base, "--", *INPUTS)
                   .decode().rstrip("\0").split("\0"))
    if release and (git("diff", "--no-ext-diff", "--name-only", base, "--", *INPUTS) or git(
        "ls-files", "--others", "--exclude-standard", "--", *INPUTS
    )):
        raise SystemExit("Non-overlay runtime inputs differ from the Fly base. Review the image pin before release.")
    # Read the immutable tree in a single batch, including on a dirty checkout.
    specs = "".join(f"{base}:{name}\n" for name in files)
    objects = BytesIO(subprocess.check_output(["git", "cat-file", "--batch"],
                                              cwd=ROOT, input=specs.encode()))
    digest = sha256()
    for name in files:
        _, kind, size = objects.readline().split()
        data = objects.read(int(size))
        if kind != b"blob" or len(data) != int(size) or objects.read(1) != b"\n":
            raise SystemExit("Unexpected Fly base object")
        if release:
            path = ROOT / name
            if path.is_symlink() or not path.is_file() or path.read_bytes() != data:
                raise SystemExit(f"Runtime input differs from the pinned Fly image: {name}")
        digest.update(f"{sha256(data).hexdigest()}  {name}\n".encode())
    if objects.read(1):
        raise SystemExit("Unexpected trailing Fly base object")
    return digest.hexdigest()


def generate(release):
    base = re.search(r'^const managedBase = "([a-f0-9]{40})"$',
                     (CLI / "fly_upgrade.go").read_text(), re.MULTILINE)[1]
    inputs = dependencies(base, release)
    paths = sorted(git("ls-tree", "-r", "--name-only", "-z", base, "--", str(SOURCE))
                   .decode().rstrip("\0").split("\0"))
    present = sorted(str(p.relative_to(ROOT)) for p in (ROOT / SOURCE).rglob("*") if not p.is_dir())
    if not paths or paths != present:
        raise SystemExit("Hub source list changed. Review the pinned runtime before updating the overlay.")

    files = {}
    for name in paths:
        path = ROOT / name
        if path.parent != ROOT / SOURCE or path.is_symlink() or not path.is_file():
            raise SystemExit("Unexpected Hub source path")
        old = git("show", base + ":" + name)
        new = path.read_bytes()
        if not old.endswith(b"\n") or not new.endswith(b"\n"):
            raise SystemExit("Hub sources must end with a newline")
        edits = []
        if old != new:
            if path.suffix != ".ts":
                raise SystemExit("Only managed TypeScript changes are supported")
            before, after = [b.decode().split("\n") for b in (old, new)]
            for kind, a, b, c, d in SequenceMatcher(None, before, after, autojunk=False).get_opcodes():
                if kind != "equal":
                    edits.append({"line": a + 1, "remove": before[a:b], "add": after[c:d]})
        files[path.name] = {"before": sha256(old).hexdigest(), "after": sha256(new).hexdigest(), "edits": edits}
    data = json.dumps({"base": base, "inputs": INPUTS, "inputsSHA256": inputs, "files": files},
                      ensure_ascii=False, indent=2).encode()
    formatter = ROOT / "node_modules/.bin/biome"
    if not formatter.is_file():
        raise SystemExit("Install the pinned formatter with pnpm install --frozen-lockfile.")
    return subprocess.check_output(
        [str(formatter), "format", "--stdin-file-path=packages/cli/flyassets/overlay.json"],
        input=data, cwd=ROOT,
    )


def main():
    if sys.argv[1:] not in ([], ["--check"], ["--release"]):
        raise SystemExit("usage: python3 pack_fly.py [--check | --release]")
    inputs = {
        "overlay.json": generate(sys.argv[1:] == ["--release"]),
        "frames.json": (ROOT / "infra/fly-renderer/frames-v2.json").read_bytes(),
    }
    for name, data in inputs.items():
        dest = ASSETS / name
        if sys.argv[1:]:
            if not dest.is_file() or dest.read_bytes() != data:
                raise SystemExit(f"Outdated {name}. Run go generate in packages/cli.")
        else:
            dest.write_bytes(data)


if __name__ == "__main__":
    main()
