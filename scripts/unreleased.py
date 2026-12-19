"""Read-only GitHub release inventory. Run from a full checkout with fresh tags."""

import argparse
import functools
import json
import os
import re
import subprocess


def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()


def pages(repo, endpoint):
    data = subprocess.check_output(
        ["gh", "api", "--paginate", "--slurp", f"repos/{repo}/{endpoint}?per_page=100"],
        text=True,
    )
    return [row for page in json.loads(data) for row in page]


def select_releases(releases, prefix):
    """Match each product independently. Draft tags and prereleases never reset the range."""
    stable, previews = [], []
    for release in releases:
        if release["draft"] or not release["published_at"]:
            continue
        tag = release["tag_name"]
        match = re.fullmatch(
            prefix + r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[a-zA-Z0-9.-]+)?",
            tag,
        )
        if not match:
            continue
        version = tuple(map(int, match.groups()[:3]))
        entry = (version, release["published_at"], tag)
        if match[4] or release["prerelease"]:
            previews.append(entry)
        else:
            stable.append(entry)
    if not stable:
        raise ValueError(f"No published stable {prefix}X.Y.Z release found")
    version, _, tag = max(stable)
    later = [(date, name) for ver, date, name in previews if ver > version]
    return tag, max(later)[1] if later else None


def tag_commit(tag):
    return git("rev-parse", "--verify", f"refs/tags/{tag}^{{commit}}")


def section(repo, releases, head, prefix, lookup):
    stable, preview = select_releases(releases, prefix)
    base = tag_commit(stable)
    # A newer release on a maintenance branch must not silently produce a false range.
    if base not in git("rev-list", "--first-parent", head).splitlines():
        raise ValueError(f"{stable} is outside the first-parent history of {head}")

    url = f"https://github.com/{repo}"
    cli = prefix == "cli-v"
    scope = "CLI · packages/cli only" if cli else "Application · all repository changes"
    lines = [
        f"## {scope}",
        f"Stable [{stable}]({url}/releases/tag/{stable}) · "
        f"[compare through {head[:10]}]({url}/compare/{base}...{head})",
    ]
    commits = git("rev-list", "--reverse", "--first-parent", f"{base}..{head}").splitlines()
    covered = set()
    if preview:
        sha = tag_commit(preview)
        lines.append(f"Latest prerelease [{preview}]({url}/releases/tag/{preview}) at {sha[:10]}.")
        if sha in commits:
            covered.update(commits[: commits.index(sha) + 1])
        elif sha != base:
            lines.append("Prerelease outside this range. No coverage inferred.")

    rows = []
    for sha in commits:
        if cli and not git("diff", "--name-only", f"{sha}^1", sha, "--", "packages/cli"):
            continue
        prs = [
            f"[#{pr['number']}]({url}/pull/{pr['number']})"
            for pr in lookup(sha)
            if pr["merged_at"] and pr["base"]["ref"] == "main"
            and pr["base"]["repo"]["full_name"].lower() == repo.lower()
        ]
        source = ", ".join(prs) or "No linked merge"
        state = "In prerelease history" if sha in covered else "Main only"
        # Treat untrusted commit subjects as text, including Markdown separators and HTML.
        subject = git("show", "-s", "--format=%s", sha).replace("`", "’").replace("|", "¦")
        rows.append(f"| {source} | [{sha[:10]}]({url}/commit/{sha}) | `{subject}` | {state} |")
    if rows:
        lines.extend(["", "| PR | Commit | Subject | Source |", "|---|---|---|---|", *rows])
    else:
        lines.append("No changes in this scope since stable.")
    return "\n".join(lines)


def report(repo, ref):
    if git("rev-parse", "--is-shallow-repository") != "false":
        raise ValueError("Use a full clone with complete history and release tags")
    head = git("rev-parse", "--verify", "--end-of-options", f"{ref}^{{commit}}")
    releases = pages(repo, "releases")

    @functools.lru_cache(maxsize=None)
    def lookup(sha):
        return pages(repo, f"commits/{sha}/pulls")

    return "\n\n".join([
        f"# Merged since stable · {head}",
        "First-parent source history. Includes documentation and reverts. "
        "Prerelease ancestry alone does not verify published artifacts or runtime behavior.",
        section(repo, releases, head, "v", lookup),
        section(repo, releases, head, "cli-v", lookup),
    ])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ref", default="origin/main", help="Reviewed main tip (default: origin/main)")
    parser.add_argument("--repo", default=os.environ.get("GITHUB_REPOSITORY", "nutrient-io/nudocs-hub"))
    options = parser.parse_args()
    print(report(options.repo, options.ref))
