"""Regenerate both renderer generations offline and verify all pins without overwriting them."""
from hashlib import sha256
from pathlib import Path
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
RENDERER = ROOT / "infra/fly-renderer"
SANDBOX = ROOT / "packages/sandbox"

# The mobile gesture change (a1c14d7) introduced a different static comment
# script. Released CLIs check the exact response body and CSP for their host.
# Preserve existing inputs and allocate a new namespace for any future change.
V1 = "35f7d0727f04a73900ec460001cfe29c497f282e"
V1_SHA = "d3da7e1400987b674bf93cee180d1a8bb62ea6493ff9bc938d4b1de69af1db8e"
V2_SHA = "0155253498845c73295209acda767583114a0690b33ec2bb1a61397883b21316"


def generate(destination, revision=None):
    sandbox = destination / "packages/sandbox"
    renderer = destination / "infra/fly-renderer"
    renderer.mkdir(parents=True)
    shutil.copyfile(RENDERER / "build.mjs", renderer / "build.mjs")
    if revision:
        archive = subprocess.check_output(
            ["git", "archive", revision, "--", "packages/sandbox/src"], cwd=ROOT
        )
        subprocess.run(["tar", "-xf", "-"], input=archive, cwd=destination, check=True)
    else:
        shutil.copytree(SANDBOX / "src", sandbox / "src")
    for name in ("package.json", "tsconfig.json"):
        shutil.copyfile(SANDBOX / name, sandbox / name)
    (sandbox / "node_modules").symlink_to(SANDBOX / "node_modules", target_is_directory=True)
    subprocess.run(["node", "build.mjs"], cwd=renderer, check=True)
    return (renderer / "frames-v2.json").read_bytes()


def check(name, generated, expected):
    if sha256(generated).hexdigest() != expected:
        raise SystemExit(f"Renderer drift for {name}. Review the sandbox and renderer versioning.")
    if generated != (RENDERER / name).read_bytes():
        raise SystemExit(f"Generated {name} differs from the checked-in renderer")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        check("frames.json", generate(root / "v1", V1), V1_SHA)
        current = generate(root / "v2")
        check("frames-v2.json", current, V2_SHA)
        if current != (ROOT / "packages/cli/flyassets/frames.json").read_bytes():
            raise SystemExit("CLI frame pin differs from the current v2 sandbox")
    print("Both renderer generations match their exact bytes. The CLI expects v2.")
