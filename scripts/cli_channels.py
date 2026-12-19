"""Owner-dispatched CLI release checks, shared with the application policy."""

import hashlib
import os
import re
import sys

import release_channels as rc

CLI_TAG = re.compile(rf"cli-v{rc.NUMBER}\.{rc.NUMBER}\.{rc.NUMBER}")


def source(tag):
    rc.common_policy(os.environ, "ENABLE_CLI_RELEASES")
    rc.require(len(tag) <= 69 and CLI_TAG.fullmatch(tag), "Use a signed cli-vX.Y.Z release")
    tip = rc.main_tip("release-cli")
    sha, signer = rc.verified_tag(tag)
    rc.require(sha == tip, "CLI tag must match the current main tip")
    selected = tuple(map(int, CLI_TAG.fullmatch(tag).groups()))
    for name in rc.run("git", "tag", "--list", "cli-v*").decode().splitlines():
        match = CLI_TAG.fullmatch(name)
        if match:
            rc.require(tuple(map(int, match.groups())) <= selected, "CLI release superseded")
    rc.validate_ci(tip)
    rc.validate_release_checks(tip)
    return tip, signer


def inventory(folder):
    names = {f"{binary}-{platform}-{arch}" + (".exe" if platform == "windows" else "")
             for binary in ("nudocs-hub", "hub") for platform in ("darwin", "linux", "windows")
             for arch in ("amd64", "arm64")}
    files = names | {"SHA256SUMS", "THIRD-PARTY-NOTICES.txt", "NOTICE", "LICENSE"}
    rc.require({p.name for p in folder.iterdir()} == files, "Unexpected CLI inventory")
    for p in folder.iterdir():
        rc.require(p.is_file() and not p.is_symlink() and p.stat().st_size, "Invalid asset")
    sums = {p.name: rc.sha256(p) for p in folder.iterdir()}
    for file in ("LICENSE", "NOTICE"):
        rc.require(sums[file] == rc.sha256(rc.ROOT / file), "Incorrect CLI notices")
    lines = (folder / "SHA256SUMS").read_text().splitlines()
    rc.require(len(lines) == len(names) and set(lines) == {f"{sums[n]}  {n}" for n in names},
               "Binary checksum mismatch")
    for name in names:
        rc.require(sums[name] == sums[name.removeprefix("nudocs-")], "Aliases do not match")
    manifest = "".join(f"{sums[n]}  {n}\n" for n in sorted(files))
    return hashlib.sha256(manifest.encode()).hexdigest()


def check(mode):
    env = os.environ
    tip, signer = source(env["REQUEST"])
    if mode == "preflight":
        return
    digest = inventory(rc.ROOT / "packages/cli/dist")
    if mode == "prepare":
        with open(env["GITHUB_OUTPUT"], "a") as output:
            print(f"revision={tip}\ndigest={digest}", file=output)
        with open(env["GITHUB_STEP_SUMMARY"], "a") as summary:
            print(f"Review {env['REQUEST']} at `{tip}`\n\n"
                  f"SSH key fingerprint `{signer}`\n\nVerified CLI inventory SHA-256 `{digest}`", file=summary)
    else:
        rc.require(mode == "publish" and tip == env["APPROVED_REVISION"]
                   and digest == env["APPROVED_DIGEST"], "Approved CLI build changed")
        rc.approved(env["GITHUB_RUN_ID"], "release-cli", env["GITHUB_ACTOR_ID"])


if __name__ == "__main__":
    check(sys.argv[1])
