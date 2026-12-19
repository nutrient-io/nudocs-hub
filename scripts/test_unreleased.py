"""Exercise the report against fixture Git history and fixture GitHub responses."""

import unittest
from unittest.mock import patch

import unreleased


def release(tag, **changes):
    return dict({"tag_name": tag, "published_at": "2026-01-01", "prerelease": False, "draft": False}, **changes)


class ReleaseInventory(unittest.TestCase):
    def test_stable_baseline_excludes_cli_drafts_and_betas(self):
        releases = [
            release("v1.2.0"), release("v1.10.0"), release("cli-v3.0.0"),
            release("v1.11.0-beta.1"), release("v2.0.0", draft=True),
            release("v1.11.0", prerelease=True, published_at="2026-01-02"),
            release("v3.0.0", published_at=None),
        ]
        self.assertEqual(unreleased.select_releases(releases, "v"), ("v1.10.0", "v1.11.0"))
        self.assertEqual(unreleased.select_releases(releases, "cli-v"), ("cli-v3.0.0", None))
        with self.assertRaises(ValueError):
            unreleased.select_releases([release("v1.11.0-beta.1", prerelease=True)], "v")

    @patch.object(unreleased, "pages")
    @patch.object(unreleased, "git")
    def test_prerelease_and_main_only_changes_before_and_after_stable(self, git, api):
        head, merged, base = ("a" * 40, "b" * 40, "c" * 40)
        history = {
            ("rev-parse", "--is-shallow-repository"): "false",
            ("rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"): head,
            ("rev-parse", "--verify", "refs/tags/v0.1.3^{commit}"): base,
            ("rev-parse", "--verify", "refs/tags/cli-v0.1.0^{commit}"): base,
            ("rev-parse", "--verify", "refs/tags/v0.1.4-beta.1^{commit}"): merged,
            ("rev-list", "--first-parent", head): "\n".join([head, merged, base]),
            ("rev-list", "--reverse", "--first-parent", f"{base}..{head}"): f"{merged}\n{head}",
            ("diff", "--name-only", f"{merged}^1", merged, "--", "packages/cli"): "packages/cli/api.go",
            ("diff", "--name-only", f"{head}^1", head, "--", "packages/cli"): "",
            ("show", "-s", "--format=%s", merged): "merge feature",
            ("show", "-s", "--format=%s", head): "direct | change",
        }
        git.side_effect = lambda *args: history[args]
        releases = [release("v0.1.3"), release("cli-v0.1.0"), release("v0.1.4-beta.1", prerelease=True)]
        pr = {"merged_at": "2026-01-01", "number": 6, "base": {"ref": "main", "repo": {"full_name": "o/r"}}}
        api.side_effect = lambda repo, path: {
            "releases": releases,
            f"commits/{merged}/pulls": [pr],
            f"commits/{head}/pulls": [dict(pr, merged_at=None)],
        }[path]
        output = unreleased.report("o/r", "HEAD")
        self.assertEqual(output.count("/pull/6"), 2)
        self.assertEqual(output.count("In prerelease history"), 1)
        self.assertEqual(output.count("direct ¦ change"), 1)
        self.assertIn("No linked merge", output)

        releases.append(release("v0.1.4"))
        stable = ("rev-parse", "--verify", "refs/tags/v0.1.4^{commit}")
        history[stable] = head
        history[("rev-list", "--reverse", "--first-parent", f"{head}..{head}")] = ""
        output = unreleased.report("o/r", "HEAD")
        self.assertIn("No changes in this scope", output)
        self.assertNotIn("beta.1", output)
        self.assertEqual(output.count("/pull/6"), 1)  # CLI still uses its own baseline.
        history[stable] = "d" * 40
        with self.assertRaises(ValueError):
            unreleased.report("o/r", "HEAD")


if __name__ == "__main__":
    unittest.main()
