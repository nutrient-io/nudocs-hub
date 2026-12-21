"""The release policy and the order of writes live together. Run only on public main."""

import base64
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from functools import lru_cache

from channel_compose import verify_compose_defaults

REPO = "nutrient-io/nudocs-hub"
REPO_ID = 1498006441
IMAGE = "ghcr.io/nutrient-io/nudocs-hub-oss"
LEGACY_IDS = {455309277, 457041010, 455309276}
LEGACY_PATHS = {".github/workflows/release.yml", ".github/workflows/resume-011.yml",
                ".github/workflows/cli-release.yml"}
ARCHIVE = "nudocs-hub.oci.tar"
CHECKSUM = ARCHIVE + ".sha256"
ROOT = Path(__file__).resolve().parents[1]
NUMBER = r"(0|[1-9][0-9]*)"
TAG = re.compile(rf"v{NUMBER}\.{NUMBER}\.{NUMBER}(?:-beta\.([1-9][0-9]*))?")
CHECKS = {"Typecheck, lint, tests", "Hub tests"} | {
    f"Browser tests ({browser} {i}/3)" for browser in ("chromium", "firefox") for i in range(1, 4)
}


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def run(*args, cwd=ROOT, stdin=None, output=subprocess.PIPE):
    # Only gh receives GH_TOKEN in its environment. Skopeo login reads stdin.
    env = os.environ.copy()
    for key in ("OSS_PUBLISH_TOKEN", "OSS_PUBLISH_USER", "GITHUB_TOKEN",
                "REGISTRY_AUTH_FILE", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"):
        env.pop(key, None)
    if args[0] == "gh":
        env["GH_REPO"] = REPO
    else:
        env.pop("GH_TOKEN", None)
    return subprocess.run(args, check=True, cwd=cwd, input=stdin, stdout=output, env=env).stdout


def api(route, **fields):
    payload = json.dumps(fields).encode() if fields else None
    options = ["-X", "PATCH", "--input", "-"] if fields else []
    return json.loads(run("gh", "api", f"repos/{REPO}{route}", *options, stdin=payload))


def owners(env):
    ids = {item.strip() for item in env.get("RELEASE_OWNER_IDS", "").split(",")}
    require(len(ids) == 2 and all(re.fullmatch("[1-9][0-9]*", x) for x in ids),
            "Configure exactly two distinct release owner IDs")
    return ids


def common_policy(env, switch):
    require(env["GITHUB_REPOSITORY"] == REPO and env["GITHUB_REPOSITORY_ID"] == str(REPO_ID)
            and env["GITHUB_REF"] == "refs/heads/main" and env.get(switch) == "true"
            and not env.get("PUBLISH_GHCR"),
            "Wrong repository, branch or disabled publication")
    allowed = owners(env)
    require(env["GITHUB_RUN_ATTEMPT"] == "1", "Dispatch afresh for a new owner approval")
    if env.get("RESUME_DIGEST"):
        require(re.fullmatch("sha256:[0-9a-f]{64}", env["RESUME_DIGEST"]), "Malformed resume digest")
    require(env["GITHUB_EVENT_NAME"] == "workflow_dispatch"
            and env["GITHUB_ACTOR_ID"] in allowed
            and env["GITHUB_TRIGGERING_ACTOR"] == env["GITHUB_ACTOR"],
            "Only a release owner can dispatch a tagged release")


def policy(env):
    common_policy(env, "ENABLE_OSS_CHANNELS")
    request = env["REQUEST"]
    require(len(request) <= 65 and TAG.fullmatch(request), "Expected vX.Y.Z or vX.Y.Z-beta.N")
    require("-beta." in request or env.get("ENABLE_OSS_STABLE") == "true",
            "Stable publishing requires separate activation after the hosted beta")
    require("-beta." in request or re.fullmatch("[1-9][0-9]*", env.get("BETA_RUN_ID", "")),
            "A stable release requires a verified beta workflow run ID")
    previous = env.get("REPAIR_ALIAS_FROM")
    if previous:
        require(env.get("ENABLE_OSS_REPAIR") == "true" and env.get("RESUME_DIGEST")
                and (previous == "absent" or re.fullmatch("sha256:[0-9a-f]{64}", previous)),
                "Enable a separately approved alias repair and name both digests")
    return request


# A real repository team is selected by the owner at cutover. Strict final
# entries prevent later CODEOWNERS patterns from overriding release ownership.
OWNED = ("/.github/CODEOWNERS", "/.github/workflows/**", "/scripts/**",
         "/Dockerfile", "/packages/cli/**")


def check_codeowners():
    path = ROOT / ".github/CODEOWNERS"
    team = os.environ.get("RELEASE_OWNER_TEAM", "")
    require(path.is_file() and not path.is_symlink() and re.fullmatch(r"@nutrient-io/[a-z0-9-]+", team),
            "Configure CODEOWNERS and the release team")
    lines = [line.split() for line in path.read_text().splitlines()
             if line.strip() and not line.lstrip().startswith("#")]
    require(lines[-len(OWNED):] == [[pattern, team] for pattern in OWNED],
            "Check final CODEOWNERS entries against the release team")


def check_main_rules():
    # A maintainer can handle a PR solo. The separate update rule restricts
    # who can merge without giving anyone an exception to the PR or CI rules.
    rules = api("/rules/branches/main?per_page=100")
    require(0 < len(rules) < 100, "Incomplete main branch rule inventory")
    ids = set()
    updates = []
    for rule in rules:
        rid = rule.get("ruleset_id")
        require(type(rid) is int and rid > 0, "Unknown main ruleset")
        if rule["type"] == "update":
            updates.append(rid)
        else:
            ids.add(rid)
    require(len(updates) == 1 and updates[0] not in ids, "Separate the main update restriction from PR and CI rules")
    require({"non_fast_forward", "deletion"} <= {r["type"] for r in rules}, "Protect main from deletion and force pushes")
    require(any(r["type"] == "pull_request" and
                (r.get("parameters") or {}).get("required_review_thread_resolution") is True
                for r in rules), "Require PRs and resolved conversations on main")
    checks = {c.get("context") for r in rules if r["type"] == "required_status_checks"
              for c in r["parameters"]["required_status_checks"] if c.get("integration_id") == 15368}
    require(CHECKS <= checks, "Require all eight GitHub Actions checks on main")
    return updates[0], ids


def audit_merge_access():
    # Only the operator readback has enough access to inspect bypass lists.
    # Never give the publisher a ruleset administration credential.
    update, protected = check_main_rules()
    for rid in protected:
        require(api(f"/rulesets/{rid}").get("bypass_actors") == [],
                "Cannot confirm main protections have no bypass")
    actors = api(f"/rulesets/{update}").get("bypass_actors")
    require(isinstance(actors, list) and len(actors) == 2 and
            all(a.get("actor_type") == "User" and a.get("bypass_mode") == "pull_request"
                and type(a.get("actor_id")) is int for a in actors) and
            {str(a["actor_id"]) for a in actors} == owners(os.environ),
            "Restrict main updates to exactly the two named owners via PR only")


def check_governance(environment):
    check_codeowners()
    check_main_rules()
    route = "/environments/" + environment
    obj = api(route)
    require(obj["name"] == environment, "Unexpected release environment")
    require(obj.get("can_admins_bypass") is False,
            f"Cannot confirm administrator bypass is disabled for {environment}")
    review = [r for r in obj["protection_rules"] if r["type"] == "required_reviewers"]
    require(len(review) == 1 and review[0].get("prevent_self_review") is False,
            "Require explicit environment approval and allow the dispatching owner to approve")
    users = review[0]["reviewers"]
    require(all(u["type"] == "User" for u in users)
            and {str(u["reviewer"]["id"]) for u in users} == owners(os.environ),
            "Use the same individual release owners in environment protection")
    branches = obj["deployment_branch_policy"]
    require(branches and branches["custom_branch_policies"] and not branches["protected_branches"],
            "Use custom deployment restrictions")
    filters = api(route + "/deployment-branch-policies?per_page=100")
    entries = filters["branch_policies"]
    require(filters["total_count"] == len(entries) == 1 and entries[0]["type"] == "branch"
            and entries[0]["name"] == "main", "Deploy from main only")


def approved(run_id, environment, actor):
    # Each owner can release alone. A dispatch is never itself an approval.
    reviewers = owners(os.environ)
    require(str(actor) in reviewers, "A release owner must dispatch the run")
    reviews = api(f"/actions/runs/{run_id}/approvals")
    require(any(r["state"].lower() == "approved" and str(r["user"]["id"]) in reviewers
                and any(e["name"] == environment for e in r["environments"]) for r in reviews),
            "Need release-owner approval of the release environment")


def check_approval(t):
    env = os.environ
    require(env.get("GH_TOKEN") and env.get("GITHUB_ACTOR"), "Missing Actions job token or actor")
    approved(env["GITHUB_RUN_ID"], "release", env["GITHUB_ACTOR_ID"])


def check_retirement():
    workflows = api("/actions/workflows?per_page=100")
    require(workflows["total_count"] == len(workflows["workflows"]), "Cannot check all workflow identities")
    retired = set()
    for workflow in workflows["workflows"]:
        if workflow["id"] in LEGACY_IDS or workflow["path"] in LEGACY_PATHS:
            require(workflow["state"] == "disabled_manually",
                    "Retire the previous tag publisher before enabling channels")
            retired.add(workflow["id"])
    require(LEGACY_IDS <= retired, "Cannot verify all previous publishers are disabled")


def check_ref_rules(*, audit=False):
    # GHCR grants write to the repository. Protect all refs on which a
    # workflow could be introduced, not just refs used for release tags.
    listing = api("/rulesets?per_page=100")
    require(len(listing) < 100, "Incomplete repository ruleset inventory")
    covered = set()
    for r in listing:
        if (r["target"] not in ("branch", "tag") or r["enforcement"] != "active"
                or r.get("source_type", "Repository") != "Repository"):
            continue
        detail = api("/rulesets/" + str(r["id"]))
        refs = detail["conditions"]["ref_name"]
        rules = {rule["type"] for rule in detail["rules"]}
        actors = detail.get("bypass_actors")
        excluded = ["refs/heads/main"] if r["target"] == "branch" else []
        if (refs["include"] == ["~ALL"] and refs["exclude"] == excluded
                and {"creation", "update", "deletion"} <= rules):
            # A workflow token may get a redacted view. Require full visibility
            # from the operator audit; never grant administration to the runner.
            if audit or "bypass_actors" in detail:
                require(isinstance(actors, list) and len(actors) == 2 and
                        all(a.get("actor_type") == "User" and a.get("bypass_mode") == "always"
                            and type(a.get("actor_id")) is int for a in actors) and
                        {str(a["actor_id"]) for a in actors} == owners(os.environ),
                        "Limit ref changes to the two named owners")
            covered.add(r["target"])
        elif (r["target"] == "tag" and not refs["exclude"]
              and {"refs/tags/v*", "refs/tags/cli-v*"} <= set(refs["include"])
              and {"update", "deletion"} <= rules):
            if audit or "bypass_actors" in detail:
                require(actors == [], "Cannot confirm immutable application and CLI tags")
            covered.add("immutable")
    require(covered == {"branch", "tag", "immutable"},
            "Protect all non-main branches, all tags and immutable release tags before publishing")


def check_signer(ref, obj):
    signature = obj["verification"].get("signature") or ""
    require(signature.startswith("-----BEGIN SSH SIGNATURE-----"), "Use an SSH release signing key")
    keys = os.environ.get("RELEASE_SIGNING_KEYS", "").strip().splitlines()
    require(keys and all(re.fullmatch(r"ssh-ed25519 [A-Za-z0-9+/]+={0,2}", k) for k in keys),
            "Configure Ed25519 public signing keys, one per line without comments")
    with tempfile.TemporaryDirectory() as folder:
        policy_file = Path(folder) / "allowed_signers"
        for key in keys:
            policy_file.write_text(f'release namespaces="git" {key}\n')
            try:
                run("git", "-c", "gpg.format=ssh", "-c", "gpg.ssh.allowedSignersFile=" + str(policy_file),
                    "verify-tag", ref)
            except subprocess.CalledProcessError:
                continue
            blob = base64.b64decode(key.split()[1], validate=True)
            return "SHA256:" + base64.b64encode(hashlib.sha256(blob).digest()).decode().rstrip("=")
    raise SystemExit("Tag not signed by an approved key")


@dataclass(frozen=True)
class Target:
    sha: str
    version: str
    alias: str
    signer: str = ""
    evidence: str = ""

    @property
    def tag(self):
        return "v" + self.version


def target(request, sha):
    require(re.fullmatch("[0-9a-f]{40}", sha), "Malformed commit")
    require(TAG.fullmatch(request), "Signed beta or stable tag required")
    return Target(sha, request[1:], "beta" if "-beta." in request else "latest")


def validate_ci(sha):
    # A successful run on a feature branch or tag with the same SHA does not count.
    route = "/actions/workflows/ci.yml/runs?branch=main&event=push&per_page=1&head_sha=" + sha
    runs = api(route)["workflow_runs"]
    require(runs, "No main push CI for this exact commit")
    ci = runs[0]
    require(ci["head_sha"] == sha and ci["head_branch"] == "main" and ci["event"] == "push"
            and ci["status"] == "completed" and ci["conclusion"] == "success",
            "Main CI did not finish successfully")
    jobs = api(f"/actions/runs/{ci['id']}/jobs?filter=latest&per_page=100")["jobs"]
    require(CHECKS <= {job["name"] for job in jobs if job["status"] == "completed"
                       and job["conclusion"] == "success"},
            "Main CI did not pass all eight required checks")


def validate_release_checks(sha):
    # Sandbox is path filtered. A manual run on main covers a release without sandbox edits.
    result = api("/actions/runs?branch=main&per_page=100&head_sha=" + sha)
    runs = result["workflow_runs"]
    require(result["total_count"] == len(runs), "Incomplete run inventory")
    for path, events, required in [
        ("dynamic/github-code-scanning/codeql", {"dynamic"},
         {"Analyze (actions)", "Analyze (go)", "Analyze (javascript-typescript)"}),
        (".github/workflows/sandbox-controls.yml", {"push", "workflow_dispatch"},
         {"Sandbox isolation controls (Chromium, Firefox, WebKit)"}),
    ]:
        eligible = [r for r in runs if r["path"] == path and r["head_sha"] == sha
                    and r["head_branch"] == "main" and r["event"] in events]
        require(eligible, "Missing release check: " + path)
        run_info = max(eligible, key=lambda r: r["id"])
        require(run_info["status"] == "completed" and run_info["conclusion"] == "success",
                "Unsuccessful release check: " + path)
        jobs = api(f"/actions/runs/{run_info['id']}/jobs?filter=latest&per_page=100")["jobs"]
        passed = {job["name"] for job in jobs if job["status"] == "completed"
                  and job["conclusion"] == "success"}
        require(required <= passed, "Missing release jobs: " + path)


def main_tip(environment="release"):
    repo = api("")
    require(repo["id"] == REPO_ID and repo["visibility"] == "public"
            and repo["full_name"] == REPO and repo["default_branch"] == "main",
            "Only the public product repository may publish")
    main = api("/branches/main")
    require(main["protected"], "Main must be protected")
    check_retirement()
    check_governance(environment)
    tip = main["commit"]["sha"]
    require(tip == os.environ["GITHUB_SHA"] == run("git", "rev-parse", "HEAD").decode().strip(),
            "Main moved. Dispatch again from current main")
    check_ref_rules()
    return tip


def verified_tag(request):
    ref = api("/git/ref/tags/" + request)["object"]
    require(ref["type"] == "tag", "Expected a signed, annotated tag")
    obj = api("/git/tags/" + ref["sha"])
    require(obj["tag"] == request and obj["object"]["type"] == "commit"
            and obj["verification"]["verified"], "Tag signature or target invalid")
    sha = obj["object"]["sha"]
    require(run("git", "rev-parse", "refs/tags/" + request).decode().strip() == ref["sha"],
            "Tag changed after checkout")
    return sha, check_signer(ref["sha"], obj)


def resolve(request):
    tip = main_tip()
    sha, key = verified_tag(request)
    require(sha == tip, "Release tag must target the reviewed main tip")
    run("git", "merge-base", "--is-ancestor", sha, tip)
    validate_ci(sha)
    validate_release_checks(sha)
    t = target(request, sha)
    evidence = stable_evidence(t) if t.alias == "latest" else ""
    return Target(t.sha, t.version, t.alias, key, evidence)


def notes(changelog, version):
    sections = list(re.finditer(r"^## \[([^\]\n]+)\].*$", changelog, re.M))
    bodies = []
    for i, match in enumerate(sections):
        if match[1] == version:
            stamp = re.fullmatch(r"## \[[^\]]+\] - ([0-9]{4}-[0-9]{2}-[0-9]{2})(?: - .+)?", match[0])
            require(stamp, "Use a YYYY-MM-DD changelog date")
            try:
                date.fromisoformat(stamp[1])
            except ValueError:
                raise SystemExit("Invalid calendar date in changelog")
            end = sections[i + 1].start() if i + 1 < len(sections) else len(changelog)
            bodies.append(changelog[match.end():end].strip())
    require(len(bodies) == 1 and bodies[0], "Need one nonempty CHANGELOG section for " + version)
    return bodies[0]


def same_notes(release, expected):
    return (release.get("body") or "").replace("\r\n", "\n").strip() == expected.strip()


def version_key(tag):
    major, minor, patch, beta = TAG.fullmatch(tag).groups()
    return int(major), int(minor), int(patch), beta is None, int(beta or 0)


def current_tags(pattern):
    # Checkout captures only the tags present when the job started. A higher
    # tag may have appeared since then, including while approvals were pending.
    pages = json.loads(run("gh", "api", "--paginate", "--slurp", f"repos/{REPO}/tags?per_page=100"))
    names = {tag["name"] for page in pages for tag in page}
    names.update(run("git", "tag", "--list", pattern).decode().splitlines())
    return names


def check_order(t, tags, published=()):
    versions = current_tags("v*") | set(published) | {"v" + v for v in tags}
    for name in versions:
        if TAG.fullmatch(name) and (t.alias == "beta" or "-beta." not in name):
            require(version_key(t.tag) >= version_key(name), "Cannot promote an older version")


def check_delta(beta_sha, t):
    run("git", "merge-base", "--is-ancestor", beta_sha, t.sha)
    # Check every change on main, including merge results. A net diff alone
    # would silently accept a runtime change followed by a revert.
    history = run("git", "log", "--first-parent", "--diff-merges=first-parent", "--root",
                  "--no-renames", "--name-only", "-z", "--format=", beta_sha + ".." + t.sha, "--")
    net = run("git", "diff", "--no-renames", "--name-only", "-z", beta_sha, t.sha, "--")
    for path in sorted(set(filter(None, (history + b"\0" + net).split(b"\0")))):
        require(path in (b"CHANGELOG.md", b"README.md", b"docs/SELF-HOSTING.md"),
                "Main changed outside release documentation. Run a new beta and restart the 48-hour window")
        for sha in (beta_sha, t.sha):
            require(run("git", "ls-tree", sha, "--", path.decode()).startswith(b"100644 blob "),
                    "Only existing text files can change after beta")


def stable_evidence(t):
    run_id = os.environ["BETA_RUN_ID"]
    info = api("/actions/runs/" + run_id)
    title = info["display_title"]
    prefix = "Application v" + t.version + "-beta."
    require(info["id"] == int(run_id) and info["event"] == "workflow_dispatch"
            and info["head_branch"] == "main" and info["run_attempt"] == 1
            and info["path"] == ".github/workflows/release-channels.yml"
            and info["status"] == "completed" and info["conclusion"] == "success"
            and str(info["actor"]["id"]) in owners(os.environ)
            and title.startswith(prefix) and re.fullmatch("[1-9][0-9]*", title[len(prefix):]),
            "Supply the successful publication run for the matching beta")
    tag = title.removeprefix("Application ")
    sha, _ = verified_tag(tag)
    require(sha == info["head_sha"], "Beta tag differs from the approved run")
    approved(run_id, "release", info["actor"]["id"])
    jobs = api(f"/actions/runs/{run_id}/jobs?filter=latest&per_page=100")["jobs"]
    require(any(job["name"] == f"Review and publish {tag[1:]} ({sha})" and
                job["status"] == "completed" and job["conclusion"] == "success" for job in jobs),
            "Missing successful protected beta job")
    release = api("/releases/tags/" + tag)
    require(not release["draft"] and release["prerelease"] and release["tag_name"] == tag
            and set(asset_digests(release)) == {ARCHIVE, CHECKSUM},
            "Matching beta release is incomplete")
    now = datetime.now(timezone.utc)
    for when in (release["published_at"], info["updated_at"]):
        require(now - datetime.fromisoformat(when) >= timedelta(hours=48),
                "Wait 48 hours after the beta publication completed")
    versions = registry_tags()
    candidates = current_tags("v*-beta.*") | {"v" + v for v in versions}
    require(tag[1:] in versions and "beta" in versions
            and not any(TAG.fullmatch(v) and version_key(v) > version_key(tag)
                        for v in candidates if "-beta." in v),
            "Use the latest matching beta")
    digest = remote_digest(tag[1:])
    require(digest == remote_digest("beta") and
            release["body"].rstrip().endswith(f"Index digest: `{digest}`"),
            "Beta alias, release and registry disagree")
    check_delta(sha, t)
    assets = tuple(sorted((a["name"], a["id"], a["digest"]) for a in release["assets"]))
    require(verified_beta_index(tag, sha, assets) == digest, "Beta archive differs from the observed index")
    return f"{tag} at {sha}, run {run_id}, index {digest}"


def asset_digests(release):
    # Download counts can legitimately change between the two reads.
    require(all(asset["state"] == "uploaded" for asset in release["assets"]),
            "Release asset upload interrupted. Review the draft")
    result = {asset["name"]: asset["digest"] for asset in release["assets"]}
    require(len(result) == len(release["assets"]) and
            all(re.fullmatch("sha256:[0-9a-f]{64}", v or "") for v in result.values()),
            "Duplicate release asset or unknown transport digest")
    return result


def release_state(t, tags):
    # List releases with a write-capable token: it includes unpublished drafts.
    pages = json.loads(run("gh", "api", "--paginate", "--slurp", f"repos/{REPO}/releases?per_page=100"))
    releases = [r for page in pages for r in page]
    candidates = [r for r in releases if r["tag_name"] == t.tag]
    require(len(candidates) <= 1, "Duplicate release drafts")
    check_order(t, tags, (r["tag_name"] for r in releases if not r["draft"]))
    if not candidates:
        require(t.version not in tags, "Existing registry tag has no release record")
        return None
    r = candidates[0]
    require(r["prerelease"] == (t.alias == "beta"), "Release type conflicts with channel")
    assets = set(asset_digests(r))
    require(assets in (set(), {ARCHIVE}, {ARCHIVE, CHECKSUM}), "Unexpected or incomplete asset set")
    require(r["draft"] or assets == {ARCHIVE, CHECKSUM}, "Published release is incomplete")
    require(t.version not in tags or ARCHIVE in assets, "Version already exists without verified bytes")
    return r


def registry_tags():
    # An unavailable, private or uninitialized package is not an empty registry.
    tags = json.loads(run("skopeo", "list-tags", "--no-creds", "docker://" + IMAGE))["Tags"]
    require(tags and "latest" in tags, "Missing public stable package")
    return set(tags)


def remote_digest(tag):
    raw = run("skopeo", "inspect", "--no-creds", "--raw", "docker://" + IMAGE + ":" + tag)
    return "sha256:" + hashlib.sha256(raw).hexdigest()


def build(t, src, archive):
    clean_docker_config(archive.parent.parent / "docker-build")
    run("docker", "buildx", "create", "--driver", "docker-container", "--use")
    run("docker", "buildx", "build", "--platform", "linux/amd64,linux/arm64", "--provenance=mode=min",
        "--output", f"type=oci,compression=gzip,dest={archive}",
        "--build-arg", "APP_VERSION=" + t.version, "--build-arg", "GIT_SHA=" + t.sha[:7],
        "--label", "org.opencontainers.image.source=https://github.com/" + REPO,
        "--label", "org.opencontainers.image.version=" + t.version,
        "--label", "org.opencontainers.image.revision=" + t.sha,
        "--label", "org.opencontainers.image.licenses=Apache-2.0",
        "--tag", IMAGE + ":" + t.version, ".", cwd=src, output=None)


def clean_docker_config(folder):
    # A fresh config for public base-image pulls and anonymous runtime checks.
    folder.mkdir()
    os.environ["DOCKER_CONFIG"] = str(folder)


def restore_release(r, directory):
    for asset in r["assets"]:
        require(asset["state"] == "uploaded", "Release asset upload interrupted. Review the draft")
        path = directory / asset["name"]
        with path.open("xb") as out:
            run("gh", "api", "-H", "Accept: application/octet-stream",
                f"repos/{REPO}/releases/assets/{asset['id']}", output=out)
        require("sha256:" + sha256(path) == asset["digest"], "Release asset digest mismatch")


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def verify_archive(t, src, archive):
    report = run(sys.executable, ROOT / "scripts/verify-oss-archive.py", archive, t.sha, t.version, cwd=src)
    digest = report.decode().strip().removeprefix("digest=")
    require(re.fullmatch("sha256:[0-9a-f]{64}", digest), "Unexpected verifier output")
    checksum = f"{sha256(archive)}  {ARCHIVE}\n".encode()
    sidecar = archive.parent / CHECKSUM
    if sidecar.exists():
        require(sidecar.read_bytes() == checksum, "Release checksum mismatch")
    else:
        sidecar.write_bytes(checksum)
    return digest


def verify_published_archive(t, record, tmp):
    restore_release(record, tmp)
    src = tmp / "notices"
    src.mkdir()
    for filename in ("LICENSE", "NOTICE"):
        (src / filename).write_bytes(run("git", "show", f"{t.sha}:{filename}"))
    return verify_archive(t, src, tmp / ARCHIVE)


@lru_cache(maxsize=1)
def verified_beta_index(tag, sha, assets):
    # Fetch the potentially large tar once per job. Each policy recheck still
    # reads the live asset IDs and transport hashes, release body and registry.
    record = {"assets": [dict(name=name, id=idx, digest=digest, state="uploaded")
                         for name, idx, digest in assets]}
    with tempfile.TemporaryDirectory() as folder:
        return verify_published_archive(target(tag, sha), record, Path(folder))


def save_draft(t, release, directory, pending, body):
    # A retry before the first upload may rebuild with different provenance.
    # Only record the digest after verifying the uploaded bytes.
    if not release:
        run("gh", "release", "create", t.tag, "--verify-tag", "--draft", "--target", t.sha,
            "--title", "NuDocs Hub " + t.tag, "--notes-file", "-",
            "--prerelease=" + str(t.alias == "beta").lower(), stdin=pending.encode())
        release = release_state(t, set())
        require(release and release["draft"], "Expected a draft")
    require(same_notes(release, body) or (release["draft"] and same_notes(release, pending)),
            "Release notes differ. Review the draft")
    existing = {a["name"] for a in release["assets"]}
    # Upload in order. A retry after losing the second upload reuses the original tar.
    for name in [ARCHIVE, CHECKSUM]:
        if name not in existing:
            require(release["draft"], "Cannot replace published assets")
            run("gh", "release", "upload", t.tag, directory / name)
    saved = api(f"/releases/{release['id']}")
    require(saved["id"] == release["id"] and saved["tag_name"] == t.tag
            and saved["draft"] == release["draft"] and saved["prerelease"] == (t.alias == "beta"),
            "Release identity changed while uploading")
    actual = asset_digests(saved)
    require(actual == {name: "sha256:" + sha256(directory / name) for name in (ARCHIVE, CHECKSUM)},
            "Uploaded files differ from verified files")
    if saved["draft"] and same_notes(saved, pending):
        saved = api(f"/releases/{release['id']}", body=body)
    require(same_notes(saved, body) and asset_digests(saved) == actual
            and saved["draft"] == release["draft"] and saved["tag_name"] == t.tag,
            "Release changed while saving verified notes")
    return saved


def copy_verified(source, tag):
    # Keep login state outside both the build context and the artifact.
    # Anonymous reads must stay anonymous even after a successful write.
    with tempfile.TemporaryDirectory() as folder:
        auth = Path(folder) / "auth.json"
        run("skopeo", "login", "--authfile", str(auth), "--username", os.environ["GITHUB_ACTOR"],
            "--password-stdin", "ghcr.io", stdin=os.environ["GH_TOKEN"].encode())
        run("skopeo", "copy", "--all", "--preserve-digests", "--src-no-creds",
            "--dest-authfile", str(auth), source, "docker://" + IMAGE + ":" + tag)


def check_runtime(ref, arch):
    # Run as the default non-root user. Archive metadata cannot prove that a
    # worker entry point or a web asset is readable in the final filesystem.
    probe = """
        test "$(id -u)" != 0
        test -r /app/apps/web/dist/favicon.svg
        grep -q '"nutrientViewers": false' /app/apps/web/dist/viewer-edition.json
        test ! -e /app/licenses/nutrient-sdk
        test ! -e /app/apps/web/dist/assets/nutrient-sdk
        grep -q '^## react - ' /app/THIRD-PARTY-NOTICES.md
        if grep -q '@nutrient-sdk/' /app/THIRD-PARTY-NOTICES.md; then exit 1; fi
        node --import tsx --input-type=module -e '
          import { HtmlMarkdownProducer } from "@artifact-hub/core";
          import { prepareHubHtml } from "./src/render-html.ts";
          for (const mode of ["static", "interactive"]) {
            const page = await prepareHubHtml("<p>Preview ready</p>", {mode});
            if (page.mode !== mode || !page.html.includes("Preview ready") ||
                !page.html.includes("Content-Security-Policy")) process.exit(1);
          }
          const result = await new HtmlMarkdownProducer().produce({
            bytes: new TextEncoder().encode("<h1>Ready</h1>"),
            itemKind: "html", kind: "markdown", mediaType: "text/html",
          });
          if (new TextDecoder().decode(result.bytes).trim() !== "# Ready") process.exit(1);
        '
    """
    run("docker", "run", "--rm", "--pull=never", "--network", "none",
        "--platform", "linux/" + arch, "--entrypoint", "sh", ref, "-ec", probe)


def linux_manifests(digest):
    # A classic Docker store cannot associate two local architectures with
    # the same index reference. Pin each pull to its verified child instead.
    raw = run("skopeo", "inspect", "--no-creds", "--raw", "docker://" + IMAGE + "@" + digest)
    require("sha256:" + hashlib.sha256(raw).hexdigest() == digest, "Registry index differs")
    children = {}
    for entry in json.loads(raw)["manifests"]:
        platform = entry["platform"]
        if platform["os"] != "linux":
            continue
        arch = platform["architecture"]
        require(arch not in children and re.fullmatch("sha256:[0-9a-f]{64}", entry["digest"]),
                "Duplicate architecture or malformed digest")
        children[arch] = entry["digest"]
    require(set(children) == {"amd64", "arm64"} and len(set(children.values())) == 2,
            "Expected distinct AMD64 and ARM64 manifests")
    return children


def publish_image(t, archive, digest):
    tags = registry_tags()
    check_order(t, tags)
    if t.version in tags:
        require(remote_digest(t.version) == digest, "Refusing to overwrite immutable image")
    else:
        copy_verified("oci-archive:" + str(archive), t.version)
    require(remote_digest(t.version) == digest, "Anonymous registry digest mismatch")
    check_platforms(digest)


def check_platforms(digest):
    # Use an empty client config for the public pull. No registry credentials in Docker.
    children = linux_manifests(digest)
    for arch in ("amd64", "arm64"):
        ref = IMAGE + "@" + children[arch]
        run("docker", "pull", "--platform", "linux/" + arch, ref, output=None)
        check_runtime(ref, arch)


def select_source(request, tmp):
    t = resolve(request)
    tags = registry_tags()
    src = tmp / "source"
    with tarfile.open(fileobj=io.BytesIO(run("git", "archive", "--format=tar", t.sha))) as tree:
        tree.extractall(src, filter="data")
    run("node", ROOT / "scripts/check-oss-hygiene.mjs", cwd=src, output=None)
    verify_compose_defaults(src, t.version)
    curated = notes((src / "CHANGELOG.md").read_text(), t.version)
    return t, tags, src, curated


def prepare(request, tmp):
    t, tags, src, _ = select_source(request, tmp)
    check_order(t, tags)
    # Main push CI and the tag signature have been checked. The build runner
    # cannot publish, see private drafts reliably or access environment secrets.
    digest = os.environ.get("RESUME_DIGEST")
    built = False
    if t.version in tags:
        published = remote_digest(t.version)
        require(not digest or digest == published, "Published version differs from requested digest")
        digest = published
    elif not digest:
        folder = Path(os.environ["RUNNER_TEMP"]) / "verified"
        folder.mkdir()
        archive = folder / ARCHIVE
        build(t, src, archive)
        digest = verify_archive(t, src, archive)
        built = True
    require(resolve(request) == t, "Source changed during preparation")
    with Path(os.environ["GITHUB_OUTPUT"]).open("a") as output:
        print(f"version={t.version}\nrevision={t.sha}\ndigest={digest}", file=output)
        print("built=" + str(built).lower(), file=output)
    with Path(os.environ["GITHUB_STEP_SUMMARY"]).open("a") as summary:
        print(f"## Requested {t.alias} · {t.version}\n\n[Source commit](https://github.com/{REPO}/commit/{t.sha})",
              file=summary)
        raw_name = run("git", "for-each-ref", "--format=%(taggername)", "refs/tags/" + t.tag)
        name = re.sub(r"[^A-Za-z0-9. _-]", "", raw_name.decode(errors="replace")).strip()[:80]
        print(f"\nAllowlisted SSH signature verified on [{t.tag}](https://github.com/{REPO}/tree/{t.tag})."
              f" Tagger metadata: `{name or 'unavailable'}`.", file=summary)
        print(f"\nSSH key fingerprint `{t.signer}`", file=summary)
        if t.evidence:
            print(f"\nTested beta: `{t.evidence}`", file=summary)
        print(f"\nReview this exact index `{digest}` before approving publication.", file=summary)


def recover(t, src, archive, tags, release):
    # A prior verified asset takes priority over any rebuilt artifact. The
    # privileged runner never builds or executes scripts from a selected tag.
    if release and release["assets"]:
        restore_release(release, archive.parent)
    else:
        require(not os.environ.get("RESUME_DIGEST"), "No recoverable archive")
        folder = Path(os.environ["RUNNER_TEMP"]) / "verified"
        require(sorted(p.name for p in folder.iterdir()) == sorted([ARCHIVE, CHECKSUM]),
                "Unexpected files in release handoff")
        for name in (ARCHIVE, CHECKSUM):
            candidate = folder / name
            require(candidate.is_file() and not candidate.is_symlink(), "Invalid release file")
            shutil.copyfile(candidate, archive.parent / name)
    return verify_archive(t, src, archive)


def repair_target(request):
    # Never turn an old commit into a publisher. Run this reviewed policy from
    # current main, and treat only the already-published bytes as repairable.
    tip = main_tip()
    sha, key = verified_tag(request)
    run("git", "merge-base", "--is-ancestor", sha, tip)
    validate_ci(tip)
    validate_release_checks(tip)
    if sha != tip:
        validate_ci(sha)
        validate_release_checks(sha)
    t = target(request, sha)
    evidence = stable_evidence(t) if t.alias == "latest" else ""
    digest = os.environ["RESUME_DIGEST"]
    previous = os.environ["REPAIR_ALIAS_FROM"]
    tags = registry_tags()
    record = release_state(t, tags)
    require(record and not record["draft"] and t.version in tags
            and record["body"].rstrip().endswith(f"Index digest: `{digest}`")
            and remote_digest(t.version) == digest, "Repair requires a published, matching version")
    if t.alias == "latest":
        require(api("/releases/latest")["id"] == record["id"], "Not the latest stable release")
    if previous == "absent":
        require(t.alias == "beta" and t.alias not in tags and not any(
            "-beta." in v and v != t.version and TAG.fullmatch("v" + v) for v in tags),
            "Expected an absent first beta alias")
    else:
        require(t.alias in tags and remote_digest(t.alias) == previous and previous != digest,
                "Alias already updated or changed")
        # An unversioned or unrecognized alias requires separate operator investigation.
        require(any(TAG.fullmatch("v" + v) and version_key("v" + v) < version_key(request)
                    and ("-beta." in v) == (t.alias == "beta") and remote_digest(v) == previous
                    for v in sorted(tags, reverse=True)), "Unknown previous alias target")
    return Target(sha, t.version, t.alias, key, evidence), record, asset_digests(record)


def repair_alias(request, tmp, stage):
    t, record, assets = repair_target(request)
    digest = os.environ["RESUME_DIGEST"]
    previous = os.environ["REPAIR_ALIAS_FROM"]
    summary = Path(os.environ["GITHUB_STEP_SUMMARY"])
    if stage == "prepare":
        with Path(os.environ["GITHUB_OUTPUT"]).open("a") as output:
            print(f"version={t.version}\nrevision={t.sha}\ndigest={digest}\nbuilt=false", file=output)
        with summary.open("a") as out:
            print(f"## Repair only {t.alias} for {t.tag}\n\n{previous} → {digest}\n\n"
                  f"Signed source {t.sha}, key {t.signer}\n\n{t.evidence}", file=out)
        return
    check_approval(t)
    require(stage == "publish" and digest == os.environ["APPROVED_DIGEST"]
            and t.sha == os.environ["APPROVED_REVISION"] and t.version == os.environ["APPROVED_VERSION"],
            "Repair approval changed")
    require(verify_published_archive(t, record, tmp) == digest, "Repair archive mismatch")
    clean_docker_config(tmp / "docker")
    check_platforms(digest)
    current, live, inventory = repair_target(request)
    require(t == current and live["id"] == record["id"] and assets == inventory, "Release changed")
    copy_verified("docker://" + IMAGE + "@" + digest, t.alias)
    require(remote_digest(t.alias) == digest, "Alias repair could not be verified")
    with summary.open("a") as out:
        print(f"Repaired {t.alias} to {digest} for {t.tag}", file=out)


def release(request, tmp):
    t, tags, src, curated = select_source(request, tmp)
    require(t.sha == os.environ["APPROVED_REVISION"] and t.version == os.environ["APPROVED_VERSION"],
            "The approved source or version changed")
    check_approval(t)
    r = release_state(t, tags)
    archive = tmp / ARCHIVE
    digest = recover(t, src, archive, tags, r)
    require(digest == os.environ["APPROVED_DIGEST"],
            "Archive does not match the approved index. For a draft retry, supply its original digest")
    introduction = f"{curated}\n\nContainer image: `{IMAGE}:{t.version}`"
    if t.evidence:
        introduction += f"\n\nTested beta: `{t.evidence}`"
    pending = f"{introduction}\n\nPending verified archive for `{t.sha}`."
    body = f"{introduction}\n\nIndex digest: `{digest}`"
    require(resolve(request) == t, "Source changed during build")
    # Recheck the release state before the first write. Never publish over
    # a draft or version introduced between the plan and the end of the build.
    fresh = release_state(t, registry_tags())
    require((fresh is None and r is None) or
            (fresh and r and fresh["id"] == r["id"] and
             asset_digests(fresh) == asset_digests(r)), "Release changed during build")
    r = save_draft(t, fresh, tmp, pending, body)
    clean_docker_config(tmp / "docker")
    require(resolve(request) == t, "Source changed before registry write")
    publish_image(t, archive, digest)
    require(resolve(request) == t, "Source changed before promotion")
    current = release_state(t, registry_tags())
    require(current and same_notes(current, body) and current["id"] == r["id"]
            and asset_digests(current) == asset_digests(r), "Release changed before publication")
    if current["draft"]:
        published = api(f"/releases/{r['id']}", draft=False,
                        make_latest="true" if t.alias == "latest" else "false")
        require(published["draft"] is False and published["tag_name"] == t.tag,
                "GitHub did not confirm publication")
    if t.alias == "latest":
        require(api("/releases/latest")["id"] == r["id"], "Latest GitHub release differs")
    require(resolve(request) == t, "Source changed before alias update")
    published = release_state(t, registry_tags())
    require(published and not published["draft"] and published["id"] == r["id"]
            and same_notes(published, body) and asset_digests(published) == asset_digests(r)
            and remote_digest(t.version) == digest, "Release changed before alias update")
    if t.alias not in registry_tags() or remote_digest(t.alias) != digest:
        copy_verified("docker://" + IMAGE + "@" + digest, t.alias)
    require(remote_digest(t.alias) == digest, "Channel digest mismatch")
    with Path(os.environ["GITHUB_STEP_SUMMARY"]).open("a") as f:
        f.write(f"## {t.alias} · {t.version}\n\n"
                f"[Source changes](https://github.com/{REPO}/commit/{t.sha}) · "
                f"[Publication run](https://github.com/{REPO}/actions/runs/{os.environ['GITHUB_RUN_ID']})\n\n"
                f"`{IMAGE}@{digest}`\n")


def audit_settings():
    """Operator-only GET checks against a separately approved local roster."""
    for key in ("RELEASE_OWNER_TEAM", "RELEASE_OWNER_IDS", "RELEASE_SIGNING_KEYS"):
        expected = os.environ.get(key, "").strip()
        require(expected and api("/actions/variables/" + key)["value"].strip() == expected,
                f"Missing or changed release setting: {key}")
    check_retirement()
    audit_merge_access()
    check_ref_rules(audit=True)
    for environment in ("release", "release-cli"):
        check_governance(environment)


if __name__ == "__main__":
    if sys.argv[1:] == ["audit"]:
        audit_settings()
        print("Release policy readback passed. Check administrators, bypass lists and secret scope separately.")
        sys.exit(0)
    request = policy(os.environ)
    require(sys.argv[1:] in (["prepare"], ["publish"]), "Use prepare or publish")
    with tempfile.TemporaryDirectory(dir=os.environ["RUNNER_TEMP"]) as directory:
        if os.environ.get("REPAIR_ALIAS_FROM"):
            repair_alias(request, Path(directory), sys.argv[1])
        else:
            action = prepare if sys.argv[1] == "prepare" else release
            action(request, Path(directory))
