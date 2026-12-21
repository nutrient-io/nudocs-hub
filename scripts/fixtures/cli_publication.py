#!/usr/bin/env python3
"""Local transports for test_cli_publication.py. Reject any unmodeled operation."""

import json
import os
from pathlib import Path
import sys


def policy():
    # Run the real inventory, digest and approval checks. The source policy (remote
    # refs, owner, signature, CI) is exercised separately by test_release_channels.py.
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    import cli_channels as cli

    def approvals(route):
        assert route == "/actions/runs/42/approvals"
        if os.environ.get("NO_APPROVAL"):
            return []
        return [dict(state="approved", user=dict(id=10), environments=[dict(name="release-cli")])]

    cli.rc.ROOT = Path.cwd().parents[1]
    cli.source = lambda tag: (os.environ["GITHUB_SHA"], "fixture")
    cli.rc.api = approvals
    cli.check("publish")
    record("approved")


def record(event):
    with Path("events").open("a") as f:
        print(event, file=f)


def transport(tool, args):
    tip = os.environ["GITHUB_SHA"]
    tag = os.environ["REQUEST"]
    repo = "repos/" + os.environ["GITHUB_REPOSITORY"]
    releases = repo + "/releases"
    state = Path("release.json")
    release = json.loads(state.read_text()) if state.exists() else None

    if tool == "git" and args == ["rev-parse", "HEAD"]:
        return tip
    if tool == "curl":
        src = Path(args[args.index("--data-binary") + 1].removeprefix("@"))
        assert src.parent == Path("dist") and args[-1] == "https://upload.invalid/?name=" + src.name
        assert args[args.index("-X") + 1] == "POST" and release["draft"]
        assert not any(a["name"] == src.name for a in release["assets"])
        asset_id = 100 + len(release["assets"])
        data = src.read_bytes()
        Path(f"asset-{asset_id}").write_bytes(data)
        release["assets"].append(dict(id=asset_id, name=src.name, state="uploaded", size=len(data)))
        state.write_text(json.dumps(release))
        record("upload " + src.name)
        return ""

    assert tool == "gh" and args[0] == "api"
    if args[1:] == ["--paginate", "--slurp", releases]:
        return [[release] if release else []]
    if args[1:] == [repo + "/git/ref/tags/" + tag]:
        return dict(object=dict(type="tag", sha="a" * 40))
    if args[1:] == [repo + "/git/tags/" + "a" * 40]:
        return dict(object=dict(type="commit", sha=tip))
    if args[1:] == [releases + "/91"]:
        return release
    if args[1:3] == ["-H", "Accept: application/octet-stream"]:
        asset_id = args[3].removeprefix(releases + "/assets/")
        assert asset_id.isdigit()
        return Path("asset-" + asset_id).read_bytes()
    if args[1:4] == ["-X", "POST", releases]:
        assert release is None and "tag_name=" + tag in args and "target_commitish=" + tip in args
        assert "draft=true" in args and "prerelease=false" in args
        release = dict(id=91, draft=True, prerelease=False, tag_name=tag,
                       upload_url="https://upload.invalid/{?name}", assets=[])
        state.write_text(json.dumps(release))
        record("create")
        return release
    if args[1:4] == ["-X", "PATCH", releases + "/91"]:
        assert release["draft"] and "draft=false" in args and "make_latest=false" in args
        release["draft"] = False
        state.write_text(json.dumps(release))
        record("publish")
        return release
    raise AssertionError("Unexpected GitHub operation")


if __name__ == "__main__":
    tool = Path(sys.argv[0]).name
    if tool == "cli_channels.py" and sys.argv[1:] == ["publish"]:
        policy()
    else:
        value = transport(tool, sys.argv[1:])
        if isinstance(value, bytes):
            sys.stdout.buffer.write(value)
        else:
            print(value if isinstance(value, str) else json.dumps(value))
