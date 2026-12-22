"""Run the checked-in CLI publication step with synthetic files and no external services."""

import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest

import cli_channels as cli


ROOT = Path(__file__).resolve().parents[1]
TIP = "b" * 40


def publication_shell():
    workflow = (ROOT / ".github/workflows/cli-publish.yml").read_text()
    _, step = workflow.split("\n        id: github_release\n")
    step = step.split("\n      - ", 1)[0]
    _, shell = step.split("\n        run: |\n")
    return textwrap.dedent(shell)


class CliPublication(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.work = root / "packages/cli"
        self.dist = self.work / "dist"
        self.dist.mkdir(parents=True)
        self.state = self.work / "release.json"
        self.events = self.work / "events"
        self.events.touch()
        shutil.copyfile(ROOT / "packages/cli/verify-github-release.sh", self.work / "verify-github-release.sh")

        # Only these local tools can be found via PATH. Do not inherit the caller's
        # credentials, Git settings, home, environment or installed release clients.
        tools = root / "bin"
        tools.mkdir()
        for name in "bash basename cmp diff jq mkdir mktemp rm sort tr wc".split():
            path = shutil.which(name)
            self.assertIsNotNone(path, f"Missing test prerequisite: {name}")
            (tools / name).symlink_to(path)
        if sha256sum := shutil.which("sha256sum"):
            (tools / "sha256sum").symlink_to(sha256sum)
        else:
            (tools / "sha256sum").write_text('#!/bin/sh\nexec /usr/bin/shasum -a 256 "$@"\n')
            (tools / "sha256sum").chmod(0o700)
        (tools / "python3").symlink_to(sys.executable)
        fixture = ROOT / "scripts/fixtures/cli_publication.py"
        for name in ("gh", "curl", "git"):
            shutil.copyfile(fixture, tools / name)
            (tools / name).chmod(0o700)
        (root / "scripts").mkdir()
        (root / "scripts/cli_channels.py").symlink_to(fixture)

        for name in ("LICENSE", "NOTICE"):
            shutil.copyfile(ROOT / name, root / name)
            shutil.copyfile(ROOT / name, self.dist / name)
        (self.dist / "THIRD-PARTY-NOTICES.txt").write_text("fixture notices")
        sums = []
        for platform in ("darwin", "linux", "windows"):
            for arch in ("amd64", "arm64"):
                for binary in ("nudocs-hub", "hub"):
                    name = f"{binary}-{platform}-{arch}" + (".exe" if platform == "windows" else "")
                    (self.dist / name).write_text(platform + arch)
                    sums.append(f"{cli.rc.sha256(self.dist / name)}  {name}\n")
        (self.dist / "SHA256SUMS").write_text("".join(sums))
        self.env = dict(PATH=str(tools), HOME=str(root), TMPDIR=str(root), GH_TOKEN="fixture",
                        REQUEST="cli-v1.2.3", GITHUB_REPOSITORY=cli.rc.REPO, GITHUB_SHA=TIP,
                        GITHUB_OUTPUT=str(root / "outputs"), GITHUB_RUN_ID="42", GITHUB_ACTOR_ID="10",
                        RELEASE_OWNER_IDS="10,20", APPROVED_REVISION=TIP, APPROVED_DIGEST=cli.inventory(self.dist))

    def publish(self, reject=None, **changes):
        self.events.write_text("")
        result = subprocess.run(["bash", "-eo", "pipefail", "-c", publication_shell()],
                                cwd=self.work, env=dict(self.env, **changes),
                                capture_output=True, text=True, timeout=90)
        events = self.events.read_text().splitlines()
        if reject:
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(reject, result.stderr)
            self.assertFalse([x for x in events if x != "approved"], events)
        else:
            self.assertEqual(result.returncode, 0, result.stderr)
            release = json.loads(self.state.read_text())
            self.assertFalse(release["draft"])
            self.assertCountEqual([a["name"] for a in release["assets"]], [f.name for f in self.dist.iterdir()])
            for f in self.dist.iterdir():
                self.assertEqual((self.work / "release-assets" / f.name).read_bytes(), f.read_bytes())
        return events

    def test_refuse_before_any_writes(self):
        self.publish("Need release-owner approval", NO_APPROVAL="1")
        self.publish("Approved CLI build changed", APPROVED_REVISION="0" * 40)
        self.publish("Approved CLI build changed", APPROVED_DIGEST="0" * 64)
        (self.dist / "hub-linux-arm64").write_text("tampered")
        self.publish("Binary checksum mismatch")
        self.assertFalse(self.state.exists())

    def test_initial_publication_replay_and_recovery(self):
        events = self.publish()
        self.assertEqual(events[:2], ["approved", "create"])
        self.assertCountEqual(events[2:-2], ["upload " + f.name for f in self.dist.iterdir()])
        self.assertEqual(events[-2:], ["approved", "publish"])
        self.assertEqual(self.publish(), ["approved"])

        release = json.loads(self.state.read_text())
        missing = release["assets"].pop()
        self.state.write_text(json.dumps(release))
        self.publish("refusing unverified mutation")
        release["draft"] = True
        self.state.write_text(json.dumps(release))
        self.assertEqual(self.publish(), ["approved", "upload " + missing["name"], "approved", "publish"])

        (self.work / f"asset-{missing['id']}").write_bytes(b"different")
        self.publish("refusing destructive overwrite")


if __name__ == "__main__":
    unittest.main()
