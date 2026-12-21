"""Offline state and policy checks. No GitHub, Docker or registry calls."""

import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import patch

import release_channels as rc
import cli_channels as cli


SHA = "a" * 40
TIP = "b" * 40
TAG_OBJECT = "c" * 40
DIGEST = "sha256:" + "d" * 64
OLD = "sha256:" + "e" * 64
STABLE = "v0.2.0"
BETA = "v0.3.0-beta.1"
ENV = {
    "GITHUB_REPOSITORY": rc.REPO, "GITHUB_REPOSITORY_ID": str(rc.REPO_ID),
    "GITHUB_REF": "refs/heads/main", "GITHUB_SHA": TIP, "ENABLE_OSS_CHANNELS": "true",
    "ENABLE_OSS_STABLE": "true", "BETA_RUN_ID": "456",
    "PUBLISH_NIGHTLY": "true", "GITHUB_ACTOR_ID": "10", "RELEASE_OWNER_IDS": "10,20",
    "RELEASE_SIGNING_KEYS": "ssh-ed25519 Zml4dHVyZQ==",
    "NIGHTLY_APPROVAL_ENABLED": "true",
    "GITHUB_ACTOR": "owner", "GITHUB_TRIGGERING_ACTOR": "owner",
    "GITHUB_EVENT_NAME": "workflow_dispatch", "REQUEST": STABLE,
    "GH_TOKEN": "mock", "GITHUB_RUN_ID": "202", "GITHUB_RUN_ATTEMPT": "1",
}


class Policy(unittest.TestCase):
    def test_publisher_is_separate_and_serialized(self):
        workflows = rc.ROOT / ".github/workflows"
        for legacy in ("release.yml", "cli-release.yml"):
            retired = (workflows / legacy).read_text()
            self.assertNotIn("push:", retired)
            self.assertNotIn(": write", retired)
            self.assertIn("if: ${{ false }}", retired)
        yml = (workflows / "release-channels.yml").read_text()
        self.assertNotIn("  push:", yml)
        self.assertEqual(yml.count("packages: write"), 1)
        self.assertNotIn("secrets.", yml)
        self.assertNotIn("OSS_PUBLISH_", yml)
        prepare, publish = yml.split("\n  publish:\n")
        self.assertNotIn(": write", prepare)
        self.assertNotIn("secrets.", prepare)
        self.assertIn("    environment: release", publish)
        self.assertIn("      queue: max", publish)
        self.assertNotIn("cancel-in-progress:", publish)
        self.assertIn("artifact-ids: ${{ needs.prepare.outputs.artifact }}", publish)
        self.assertIn("      packages: write", publish)
        self.assertIn("      contents: write", publish)
        self.assertIn("GH_TOKEN: ${{ github.token }}", publish)
        self.assertNotIn("packages:", prepare)
        for other in workflows.glob("*.y*ml"):
            if other.name != "release-channels.yml":
                self.assertNotIn("packages: write", other.read_text())

    def test_enabled_legacy_workflow_or_partial_inventory_blocks(self):
        for workflow in (dict(id=457041010, path="other", state="active"),
                         dict(id=1, path=".github/workflows/release.yml", state="active")):
            with patch.object(rc, "api", return_value=dict(total_count=1, workflows=[workflow])):
                with self.assertRaises(SystemExit):
                    rc.check_retirement()
        with patch.object(rc, "api", return_value=dict(total_count=2, workflows=[])), self.assertRaises(SystemExit):
            rc.check_retirement()

    def test_signing_is_restricted_beyond_the_github_verified_flag(self):
        for signature, keys in [("-----BEGIN PGP SIGNATURE-----", ENV["RELEASE_SIGNING_KEYS"]),
                                ("-----BEGIN SSH SIGNATURE-----", ""),
                                ("-----BEGIN SSH SIGNATURE-----", "ssh-ed25519 unsupported comment")]:
            with patch.dict(os.environ, RELEASE_SIGNING_KEYS=keys), self.assertRaises(SystemExit):
                rc.check_signer(TAG_OBJECT, {"verification": {"signature": signature}})

    def test_retired_publishers_must_be_accounted_for(self):
        for state in ("deleted", "active", None):
            workflows = [dict(id=455309277, path="old", state="disabled_manually")]
            if state:
                workflows.append(dict(id=457041010, path="resume", state=state))
            with self.subTest(state=state), patch.object(rc, "api", return_value=dict(
                    total_count=len(workflows), workflows=workflows)), self.assertRaises(SystemExit):
                rc.check_retirement()

    def test_no_scheduled_publication_in_first_cut(self):
        workflow = (rc.ROOT / ".github/workflows/release-channels.yml").read_text()
        self.assertNotIn("  schedule:", workflow)
        self.assertNotIn("PUBLISH_NIGHTLY:", workflow)

    def test_ref_policy_blocks_incomplete_coverage_and_ambiguous_permissions(self):
        routes = ref_rules()
        with patch.dict(os.environ, ENV), patch.object(rc, "api", side_effect=routes.__getitem__):
            rc.check_ref_rules(audit=True)
            for rid in (11, 12, 13):
                rule = routes[f"/rulesets/{rid}"]
                for key, wrong in [
                    ("rules", rule["rules"][1:]),
                    ("conditions", dict(ref_name=dict(include=["refs/tags/v*"], exclude=[]))),
                    ("conditions", dict(ref_name=dict(include=["~ALL"], exclude=["refs/tags/test"]))),
                ]:
                    with self.subTest(rid=rid, key=key), patch.dict(rule, {key: wrong}), self.assertRaises(SystemExit):
                        rc.check_ref_rules()
                # GitHub can redact bypass lists for a read-only Actions token.
                with patch.dict(rule):
                    del rule["bypass_actors"]
                    rc.check_ref_rules()
                    with self.assertRaises(SystemExit):
                        rc.check_ref_rules(audit=True)
                for actor in (dict(actor_type="User", actor_id=30, bypass_mode="always"),
                              dict(actor_type="RepositoryRole", actor_id=5, bypass_mode="always")):
                    with patch.dict(rule, bypass_actors=[actor]), self.assertRaises(SystemExit):
                        rc.check_ref_rules(audit=True)

    def test_role_in_place_of_either_owner_is_refused(self):
        routes = ref_rules()
        with patch.dict(os.environ, ENV), patch.object(rc, "api", side_effect=routes.__getitem__):
            for rid in (11, 12):
                actor = routes[f"/rulesets/{rid}"]["bypass_actors"][0]
                for wrong in [dict(actor_type="RepositoryRole"), dict(actor_id=30), dict(bypass_mode="exempt")]:
                    with patch.dict(actor, wrong), self.assertRaises(SystemExit):
                        rc.check_ref_rules(audit=True)

    def test_incomplete_or_wrong_ci_is_rejected(self):
        run = dict(head_sha=SHA, head_branch="main", event="push", id=4, status="completed",
                   conclusion="success")
        for field, value in [("head_sha", TIP), ("head_branch", "other"), ("event", "pull_request"),
                             ("status", "queued"), ("conclusion", "cancelled"), ("conclusion", "skipped")]:
            with patch.object(rc, "api", return_value={"workflow_runs": [{**run, field:value}]}), \
                    self.assertRaises(SystemExit):
                rc.validate_ci(SHA)
        jobs = [dict(name=n, status="completed", conclusion="success") for n in rc.CHECKS]
        jobs[0]["conclusion"] = "skipped"
        with patch.object(rc, "api", side_effect=[{"workflow_runs": [run]}, {"jobs": jobs}]), \
                self.assertRaises(SystemExit):
            rc.validate_ci(SHA)

    def test_pulls_are_bound_to_distinct_children_of_the_verified_index(self):
        children = {"amd64": "sha256:" + "1" * 64, "arm64": "sha256:" + "2" * 64}
        manifests = [dict(platform=dict(os="linux", architecture=a), digest=d) for a, d in children.items()]
        manifests.append(dict(platform=dict(os="unknown", architecture="unknown")))
        raw = json.dumps({"manifests": manifests}).encode()
        with patch.object(rc, "run", return_value=raw):
            self.assertEqual(rc.linux_manifests("sha256:" + rc.hashlib.sha256(raw).hexdigest()), children)
            with self.assertRaises(SystemExit):
                rc.linux_manifests(OLD)
        manifests[1]["digest"] = children["amd64"]
        raw = json.dumps({"manifests": manifests}).encode()
        with patch.object(rc, "run", return_value=raw), self.assertRaises(SystemExit):
            rc.linux_manifests("sha256:" + rc.hashlib.sha256(raw).hexdigest())

    def test_manual_dispatch_only(self):
        self.assertEqual(rc.policy(ENV), STABLE)
        for key, wrong in [
            ("GITHUB_REPOSITORY", "nutrient-io/other"), ("ENABLE_OSS_CHANNELS", ""),
            ("PUBLISH_GHCR", "true"),
            ("GITHUB_RUN_ATTEMPT", "2"), ("RESUME_DIGEST", "wrong"),
            ("GITHUB_REPOSITORY_ID", "1"), ("GITHUB_REF", "refs/heads/feature"),
            ("GITHUB_EVENT_NAME", "push"), ("GITHUB_EVENT_NAME", "pull_request"),
            ("RELEASE_OWNER_IDS", ""), ("RELEASE_OWNER_IDS", "10,10"), ("GITHUB_ACTOR_ID", "11"),
            ("RELEASE_OWNER_IDS", "10,20,30"),
            ("GITHUB_TRIGGERING_ACTOR", "other"),
        ]:
            with self.subTest(key=key), self.assertRaises(SystemExit):
                rc.policy({**ENV, key: wrong})

    def test_no_nightly_dispatch_even_with_legacy_switches(self):
        for event in ("schedule", "workflow_dispatch"):
            with self.subTest(event=event), self.assertRaises(SystemExit):
                rc.policy(dict(ENV, GITHUB_EVENT_NAME=event, REQUEST="nightly"))

    def test_tags(self):
        for bad in ("", "latest", "cli-v0.1.0", "v00.2.0", "v1.2.3-alpha", "v0.1.2-beta.00",
                    "v1.1.0-rc.1", "v1.2.3\n", "v1.2." + "9" * 65):
            with self.subTest(tag=bad), self.assertRaises(SystemExit):
                rc.policy(dict(ENV, REQUEST=bad))

    def test_beta_only_commissioning(self):
        for flag in ("", "false", "TRUE"):
            env = dict(ENV, ENABLE_OSS_STABLE=flag)
            self.assertEqual(rc.policy(dict(env, REQUEST=BETA)), BETA)
            with self.assertRaises(SystemExit):
                rc.policy(env)
        self.assertEqual(rc.policy(dict(ENV, REQUEST=BETA)), BETA)

    def test_notes_are_specific_to_one_release(self):
        self.assertEqual(rc.notes("## [Unreleased]\nA\n## [0.2.0] - 2026-12-18 - Patch\nB\n## [0.1.0]\nC", "0.2.0"), "B")
        for bad in ("## [0.2.01]\nA", "## [0.2.0]\n", "## [0.2.0]\na\n## [0.2.0]\nb"):
            with self.assertRaises(SystemExit):
                rc.notes(bad, "0.2.0")
        self.assertTrue(rc.same_notes({"body": "A\r\nB\r\n"}, "A\nB"))
        self.assertFalse(rc.same_notes({"body": "A\nC"}, "A\nB"))

    def test_notes_require_a_calendar_date(self):
        for day in ("", "2026-02-29", "2024-02-31", "2025-13-01", "20261218", "2026-12-18extra"):
            with self.subTest(day=day), self.assertRaises(SystemExit):
                rc.notes(f"## [0.2.0] - {day}\nNotes", "0.2.0")
        self.assertEqual(rc.notes("## [0.2.0] - 2024-02-29\nNotes", "0.2.0"), "Notes")

    def test_no_token_in_build_commands(self):
        with patch.dict(os.environ, ENV, OSS_PUBLISH_TOKEN="unused", GITHUB_TOKEN="unused",
                        REGISTRY_AUTH_FILE="unused"), patch("subprocess.run") as call:
            rc.run("docker", "buildx", "build", ".")
            self.assertNotIn("GH_TOKEN", call.call_args.kwargs["env"])
            self.assertNotIn("OSS_PUBLISH_TOKEN", call.call_args.kwargs["env"])
            self.assertNotIn("AWS_SECRET_ACCESS_KEY", call.call_args.kwargs["env"])
            rc.run("gh", "api", "user")
            self.assertEqual(call.call_args.kwargs["env"]["GH_TOKEN"], ENV["GH_TOKEN"])
            self.assertNotIn("OSS_PUBLISH_TOKEN", call.call_args.kwargs["env"])
            rc.run("skopeo", "login")
            self.assertNotIn("GH_TOKEN", call.call_args.kwargs["env"])
            self.assertNotIn("GITHUB_TOKEN", call.call_args.kwargs["env"])
            self.assertNotIn("REGISTRY_AUTH_FILE", call.call_args.kwargs["env"])
            self.assertNotIn("OSS_PUBLISH_TOKEN", call.call_args.kwargs["env"])

    def test_registry_auth_is_scoped_to_each_copy_and_removed_on_failure(self):
        for fail in (False, True):
            with self.subTest(fail=fail), patch.dict(os.environ, ENV, OSS_PUBLISH_TOKEN="unused"), \
                    patch("subprocess.run") as call:
                auth_paths = []

                def child(args, **kwargs):
                    self.assertNotIn("GH_TOKEN", kwargs["env"])
                    self.assertNotIn("OSS_PUBLISH_TOKEN", kwargs["env"])
                    self.assertNotIn(ENV["GH_TOKEN"], args)
                    if args[:2] == ("skopeo", "login"):
                        self.assertEqual(args[args.index("--username")+1], ENV["GITHUB_ACTOR"])
                        self.assertEqual(kwargs["input"], ENV["GH_TOKEN"].encode())
                        self.assertIn("--password-stdin", args)
                        auth = Path(args[args.index("--authfile")+1])
                        self.assertFalse(auth.parent.stat().st_mode & 0o077)
                        auth.write_text("fixture")
                        auth_paths.append(auth)
                    else:
                        self.assertEqual(args[:2], ("skopeo", "copy"))
                        self.assertEqual(Path(args[args.index("--dest-authfile")+1]), auth_paths[0])
                        self.assertIn("--src-no-creds", args)
                        self.assertIn("--preserve-digests", args)
                        self.assertIn("--all", args)
                        if fail:
                            raise ConnectionError()
                    return type("Result", (), {"stdout": b""})

                call.side_effect = child
                if fail:
                    with self.assertRaises(ConnectionError):
                        rc.copy_verified("docker://" + rc.IMAGE + "@" + DIGEST, "beta")
                else:
                    rc.copy_verified("oci-archive:fixture", "0.1.5-beta.1")
                self.assertEqual(call.call_count, 2)
                self.assertFalse(auth_paths[0].exists())

    def test_immutable_versions_and_stale_promotion(self):
        with patch.object(rc, "run", return_value=b"[[]]"):
            for tag, newer in [(STABLE, "0.10.0"), (BETA, "0.3.0-beta.11"), (BETA, "0.3.0")]:
                with self.assertRaises(SystemExit):
                    rc.release_state(rc.target(tag, SHA), {newer})
            self.assertIsNone(rc.release_state(rc.target(STABLE, SHA), {"0.3.0-beta.1"}))
            with self.assertRaises(SystemExit):
                rc.release_state(rc.target(STABLE, SHA), {STABLE[1:]})


def ref_rules():
    listing = []
    routes = {"/rulesets?per_page=100": listing}
    for rid, target in [(11, "branch"), (12, "tag"), (13, "tag")]:
        listing.append(dict(id=rid, target=target, enforcement="active"))
        routes[f"/rulesets/{rid}"] = dict(
            rules=[dict(type=k) for k in (("update", "deletion") if rid == 13 else ("creation", "update", "deletion"))],
            conditions={"ref_name": dict(include=["refs/tags/v*", "refs/tags/cli-v*"] if rid == 13 else ["~ALL"],
                                         exclude=["refs/heads/main"] if rid == 11 else [])},
            bypass_actors=[] if rid == 13 else [
                dict(actor_id=uid, actor_type="User", bypass_mode="always") for uid in (10, 20)],
        )
    return routes


def main_rules():
    return [
        dict(type="pull_request", ruleset_id=7, parameters=dict(
            required_approving_review_count=0, require_code_owner_review=False,
            require_last_push_approval=False, required_review_thread_resolution=True)),
        dict(type="required_status_checks", ruleset_id=7, parameters=dict(required_status_checks=[
            dict(context=name, integration_id=15368) for name in sorted(rc.CHECKS)])),
        dict(type="deletion", ruleset_id=7), dict(type="non_fast_forward", ruleset_id=7),
        dict(type="update", ruleset_id=8),
    ]


class Governance(unittest.TestCase):
    def test_operator_audit_checks_both_routes_without_writes(self):
        roster = {key: ENV[key] for key in ("RELEASE_OWNER_IDS", "RELEASE_SIGNING_KEYS")}
        roster["RELEASE_OWNER_TEAM"] = "@nutrient-io/fixture"
        def read(route):
            name = route.removeprefix("/actions/variables/")
            self.assertEqual(route, "/actions/variables/" + name)
            return {"value": roster[name]}
        with patch.dict(os.environ, roster), patch.object(rc, "api", side_effect=read), \
                patch.object(rc, "audit_merge_access") as access, \
                patch.object(rc, "check_governance") as check, patch.object(rc, "check_ref_rules") as refs, \
                patch.object(rc, "check_retirement") as retired, patch.object(rc, "run", side_effect=AssertionError):
            rc.audit_settings()
            retired.assert_called_once_with()
            access.assert_called_once_with()
            self.assertEqual([c.args for c in check.call_args_list], [("release",), ("release-cli",)])
            refs.assert_called_once_with(audit=True)
            for key in roster:
                with self.subTest(changed=key), patch.dict(roster, {key: "changed"}), \
                        self.assertRaisesRegex(SystemExit, key):
                    rc.audit_settings()
                with self.subTest(absent=key), patch.dict(os.environ, {key: ""}), \
                        self.assertRaisesRegex(SystemExit, key):
                    rc.audit_settings()

    def test_solo_merge_requires_pr_only_owner_access_and_ci(self):
        records = {
            "/rules/branches/main?per_page=100": main_rules(),
            "/rulesets/7": dict(bypass_actors=[]),
            "/rulesets/8": dict(bypass_actors=[
                dict(actor_type="User", actor_id=x, bypass_mode="pull_request") for x in (10, 20)]),
        }
        with patch.dict(os.environ, ENV), patch.object(rc, "api", side_effect=records.__getitem__):
            rc.audit_merge_access()
            for actor in (dict(actor_type="Team"), dict(actor_id=30), dict(bypass_mode="always")):
                with patch.dict(records["/rulesets/8"]["bypass_actors"][0], actor), self.assertRaises(SystemExit):
                    rc.audit_merge_access()
            with patch.dict(records["/rulesets/7"], bypass_actors=[dict(actor_type="OrganizationAdmin")]), \
                    self.assertRaises(SystemExit):
                rc.audit_merge_access()
            for rule in (7, 8):
                with patch.dict(records["/rulesets/" + str(rule)], {}, clear=True), self.assertRaises(SystemExit):
                    rc.audit_merge_access()
            with patch.dict(records["/rulesets/8"], bypass_actors=records["/rulesets/8"]["bypass_actors"][:1]), \
                    self.assertRaises(SystemExit):
                rc.audit_merge_access()

    def test_refuse_missing_or_combined_main_protections(self):
        for index in range(len(main_rules())):
            rules = main_rules()
            rules.pop(index)
            with self.subTest(index=index), patch.object(rc, "api", return_value=rules), self.assertRaises(SystemExit):
                rc.check_main_rules()
        for field, value in (("context", "Wrong"), ("integration_id", 0)):
            rules = main_rules()
            rules[1]["parameters"]["required_status_checks"][0][field] = value
            with patch.object(rc, "api", return_value=rules), self.assertRaises(SystemExit):
                rc.check_main_rules()
        rules = main_rules()
        rules[-1]["ruleset_id"] = 7
        with patch.object(rc, "api", return_value=rules), self.assertRaises(SystemExit):
            rc.check_main_rules()

    def test_frozen_main_catches_reverted_runtime_changes(self):
        def history(*args):
            if args[:2] == ("git", "log"):
                self.assertIn("--first-parent", args)
                self.assertIn("--diff-merges=first-parent", args)
                self.assertIn(SHA + ".." + TIP, args)
                return b"CHANGELOG.md\0apps/hub/src/app.ts\0apps/hub/src/app.ts\0"
            if args[:2] == ("git", "diff"):
                return b"CHANGELOG.md\0"
            if args[:2] == ("git", "ls-tree"):
                return b"100644 blob x"
            self.assertEqual(args[:2], ("git", "merge-base"))
            return b""
        with patch.object(rc, "run", side_effect=history), self.assertRaisesRegex(SystemExit, "new beta"):
            rc.check_delta(SHA, rc.target(STABLE, TIP))

    def test_legacy_cli_cannot_remain_active(self):
        workflows = [dict(id=n, path="legacy", state="active" if n == 455309276 else "disabled_manually")
                     for n in (455309277, 457041010, 455309276)]
        with patch.object(rc, "api", return_value=dict(total_count=3, workflows=workflows)), \
                self.assertRaises(SystemExit):
            rc.check_retirement()

    def test_duplicate_or_undigested_assets_refused(self):
        entry = dict(name=rc.ARCHIVE, state="uploaded", digest=DIGEST)
        for items in [[entry, entry], [{**entry, "digest": None}], [{**entry, "state": "starter"}]]:
            with self.assertRaises(SystemExit):
                rc.asset_digests({"assets": items})

    def test_exact_codeowners(self):
        with tempfile.TemporaryDirectory() as d, patch.object(rc, "ROOT", Path(d)), \
                patch.dict(os.environ, RELEASE_OWNER_TEAM="@nutrient-io/test-team"):
            path = Path(d) / ".github/CODEOWNERS"
            path.parent.mkdir()
            with self.assertRaises(SystemExit):
                rc.check_codeowners()
            lines = "".join(f"{pattern} @nutrient-io/test-team\n" for pattern in rc.OWNED)
            for wrong in (lines + "* @other\n", lines.replace("/Dockerfile", "*.txt"),
                          lines.replace("test-team", "outsider")):
                path.write_text(wrong)
                with self.assertRaises(SystemExit):
                    rc.check_codeowners()
            path.write_text(lines)
            rc.check_codeowners()

    def test_key_fingerprint_selects_the_verifying_key(self):
        obj = {"verification": {"signature": "-----BEGIN SSH SIGNATURE-----"}}
        with patch.dict(os.environ, RELEASE_SIGNING_KEYS="ssh-ed25519 eA==\nssh-ed25519 YQ=="), \
                patch.object(rc, "run", side_effect=[subprocess.CalledProcessError(1, "git"), b""]) as run:
            expected = "SHA256:" + rc.base64.b64encode(rc.hashlib.sha256(b"a").digest()).decode().rstrip("=")
            self.assertEqual(rc.check_signer(TAG_OBJECT, obj), expected)
            self.assertEqual(run.call_count, 2)

    def test_beta_only_release_delta(self):
        stable = rc.target(STABLE, TIP)
        with patch.object(rc, "run", side_effect=[b"", b"CHANGELOG.md\0", b"CHANGELOG.md\0",
                                                  b"100644 blob x", b"100644 blob y"]):
            rc.check_delta(SHA, stable)
        for delta in (b"Dockerfile", b"pnpm-lock.yaml", b"README.md\0scripts/publish", b"apps/hub/src/app.ts",
                      b"packages/cli/main.go", b".github/workflows/ci.yml", b"docker-compose.local.yml"):
            with patch.object(rc, "run", side_effect=[b"", b"", delta]+[b"100644 blob x"]*2), self.assertRaises(SystemExit):
                rc.check_delta(SHA, stable)
        with patch.object(rc, "run", side_effect=[b"", b"", b"README.md\0", b"120000 blob x"]), self.assertRaises(SystemExit):
            rc.check_delta(SHA, stable)
        with patch.object(rc, "run", side_effect=subprocess.CalledProcessError(1, "git")), \
                self.assertRaises(subprocess.CalledProcessError):
            rc.check_delta(SHA, stable)

    def test_stable_allows_documented_preparation_after_clean_freeze(self):
        def history(*args):
            if args[:2] == ("git", "merge-base"):
                return b""
            if args[:2] in (("git", "log"), ("git", "diff")):
                return b"CHANGELOG.md\0README.md\0docs/SELF-HOSTING.md\0CHANGELOG.md\0"
            self.assertEqual(args[:2], ("git", "ls-tree"))
            return b"100644 blob x"
        with patch.object(rc, "run", side_effect=history):
            rc.check_delta(SHA, rc.target(STABLE, TIP))

    def test_matching_hosted_beta(self):
        tag = "v0.2.0-beta.3"
        old = (rc.datetime.now(rc.timezone.utc) - rc.timedelta(hours=49)).isoformat()
        recent = (rc.datetime.now(rc.timezone.utc) - rc.timedelta(hours=47)).isoformat()
        info = dict(display_title="Application " + tag, head_branch="main", id=456, head_sha=SHA,
                    event="workflow_dispatch", path=".github/workflows/release-channels.yml",
                    run_attempt=1, status="completed", conclusion="success", actor=dict(id=10), updated_at=old)
        job = dict(name=f"Review and publish {tag[1:]} ({SHA})", status="completed", conclusion="success")
        review = dict(state="approved", user=dict(id=20), environments=[dict(name="release")])
        payload = b"beta archive"
        checksum = rc.hashlib.sha256(payload).hexdigest()
        sidecar = f"{checksum}  {rc.ARCHIVE}\n".encode()
        files = {1: payload, 2: sidecar}
        def asset(name, idx):
            return dict(id=idx, state="uploaded", name=name,
                        digest="sha256:" + rc.hashlib.sha256(files[idx]).hexdigest())
        release = dict(id=78, tag_name=tag, draft=False, prerelease=True, body=f"Index digest: `{DIGEST}`",
                       assets=[asset(rc.ARCHIVE, 1), asset(rc.CHECKSUM, 2)], published_at=old)
        verified = []
        def transport(*args, **kwargs):
            if args[:2] == ("git", "tag"):
                return b""
            if args[:2] == ("git", "show"):
                self.assertIn(args[2], [SHA + ":LICENSE", SHA + ":NOTICE"])
                return b"notice"
            if args[:3] == ("gh", "api", "--paginate"):
                return remote
            if args[:2] == ("gh", "api") and "/assets/" in args[-1]:
                kwargs["output"].write(files[int(args[-1].split("/")[-1])])
                return
            if args[0] == rc.sys.executable:
                self.assertEqual(args[2].read_bytes(), payload)
                self.assertEqual(args[3:], (SHA, tag[1:]))
                self.assertEqual((kwargs["cwd"] / "NOTICE").read_bytes(), b"notice")
                verified.append(args[3:])
                return ("digest=" + DIGEST).encode()
            self.fail(args)
        routes = {"/actions/runs/456": info, "/actions/runs/456/approvals": [review],
                  "/actions/runs/456/jobs?filter=latest&per_page=100": dict(jobs=[job]),
                  "/releases/tags/" + tag: release}
        tags = {tag[1:]: DIGEST, "beta": DIGEST}
        stable = rc.target(STABLE, TIP)
        with patch.dict(os.environ, ENV), patch.object(rc, "approved", wraps=rc.approved), \
                patch.object(rc, "api", side_effect=routes.__getitem__), \
                patch.object(rc, "verified_tag", return_value=(SHA, "key")), \
                patch.object(rc, "run", side_effect=transport), \
                patch.object(rc, "registry_tags", side_effect=lambda: set(tags)), \
                patch.object(rc, "remote_digest", side_effect=tags.__getitem__), \
                patch.object(rc, "check_delta") as delta:
            remote = b'[[{"name":"v0.2.0-beta.3"}]]'
            self.assertIn(tag, rc.stable_evidence(stable))
            delta.assert_called_once_with(SHA, stable)
            for record, change in [
                (info, dict(display_title="Repair " + tag)),
                (info, dict(display_title="Application v0.2.1-beta.1")), (info, dict(head_branch="other")),
                (info, dict(run_attempt=2)), (info, dict(updated_at=recent)), (info, dict(head_sha=TIP)),
                (info, dict(actor=dict(id=99))), (info, dict(event="push")), (info, dict(conclusion="failure")),
                (release, dict(draft=True)), (release, dict(body="wrong")), (release, dict(published_at=recent)),
                (release, dict(assets=[])), (job, dict(conclusion="skipped")), (job, dict(name="skipped")),
                (review, dict(user=dict(id=30))), (tags, dict(beta=OLD)), (tags, {"0.2.0-beta.4": OLD}),
            ]:
                with self.subTest(change=change), patch.dict(record, change), self.assertRaises(SystemExit):
                    rc.stable_evidence(stable)

            # Repeated policy checks reuse only a byte-verified asset inventory.
            with patch.dict(review, user=dict(id=10)):
                self.assertIn(tag, rc.stable_evidence(stable))
            self.assertEqual(len(verified), 1)
            with patch.dict(release["assets"][0], digest=OLD), self.assertRaisesRegex(SystemExit, "asset digest"):
                rc.stable_evidence(stable)
            with patch.dict(files, {2: b"wrong sidecar"}), \
                    patch.dict(release["assets"][1], asset(rc.CHECKSUM, 2)), \
                    self.assertRaisesRegex(SystemExit, "checksum"):
                rc.stable_evidence(stable)
            with patch.dict(tags, {tag[1:]: OLD, "beta": OLD}), \
                    patch.dict(release, body=f"Index digest: `{OLD}`"), \
                    self.assertRaisesRegex(SystemExit, "Beta archive"):
                rc.stable_evidence(stable)
            # A newer tag can arrive while this run waits for approval. It may
            # still be unpublished, so checking only GHCR misses it.
            remote = b'[[{"name":"v0.2.0-beta.3"}],[{"name":"v0.2.0-beta.10"}]]'
            with self.assertRaisesRegex(SystemExit, "latest matching beta"):
                rc.stable_evidence(stable)

    def test_archive_source_and_runtime_labels(self):
        verifier = rc.ROOT / "scripts/verify-oss-archive.py"
        spec = importlib.util.spec_from_file_location("verifier", verifier)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        metadata = dict(Labels={"org.opencontainers.image.source": "https://github.com/" + rc.REPO,
                                "org.opencontainers.image.version": "0.1.4"},
                        Env=["APP_VERSION=0.1.4", "GIT_SHA=" + TIP[:7]])
        module.check_runtime_metadata(metadata, TIP, "0.1.4")
        for key in ("source", "version"):
            with patch.dict(metadata["Labels"], {"org.opencontainers.image." + key: "other"}), \
                    self.assertRaises(ValueError):
                module.check_runtime_metadata(metadata, TIP, "0.1.4")
        for values in (metadata["Env"][:1], metadata["Env"][1:], metadata["Env"] + ["APP_VERSION=0.1.1"]):
            with patch.dict(metadata, Env=values), self.assertRaises(ValueError):
                module.check_runtime_metadata(metadata, TIP, "0.1.4")

    def test_cli_workflow_is_dispatch_only(self):
        content = (rc.ROOT / ".github/workflows/cli-publish.yml").read_text()
        prepare, publish = content.split("\n  publish:\n")
        self.assertNotIn("push:", content)
        self.assertNotIn("secrets.", prepare)
        self.assertNotIn(": write", prepare)
        self.assertIn("environment: release-cli", publish)
        self.assertIn("group: nudocs-hub-cli-publication", publish)
        self.assertIn("artifact-ids: \u0024{{ needs.prepare.outputs.artifact }}", publish)
        self.assertIn('export GITHUB_REF_NAME="$REQUEST"', publish)
        self.assertLess(publish.index("scripts/cli_channels.py publish"), publish.index("gh api"))
        self.assertEqual(3, publish.count("scripts/cli_channels.py publish"))

    def test_cli_notes_link_the_verified_tag(self):
        workflow = (rc.ROOT / ".github/workflows/cli-publish.yml").read_text()
        for file in ("README.md", "CHANGELOG.md"):
            self.assertIn("/blob/$REQUEST/packages/cli/" + file, workflow)
        self.assertNotIn("#install-the-cli", workflow)
        self.assertIn("Windows, Linux and Intel Macs is experimental", workflow)
        self.assertIn('grep -Fxq "## [${REQUEST#cli-v}]" CHANGELOG.md', workflow)

    def test_cli_source_owner_and_approval(self):
        env = dict(ENV, ENABLE_CLI_RELEASES="true", REQUEST="cli-v0.1.1",
                   APPROVED_REVISION=TIP, APPROVED_DIGEST=DIGEST)
        with patch.dict(os.environ, env), patch.object(rc, "main_tip", return_value=TIP) as tip, \
                patch.object(rc, "verified_tag", return_value=(TIP, "key")), \
                patch.object(rc, "validate_ci"), patch.object(rc, "validate_release_checks"), \
                patch.object(rc, "run", side_effect=lambda *args: remote if args[0] == "gh" else b"cli-v0.1.0"), \
                patch.object(cli, "inventory", return_value=DIGEST), \
                patch.object(rc, "api", return_value=[dict(state="approved", user=dict(id=20),
                                 environments=[dict(name="release-cli")])]):
            remote = b'[[{"name":"cli-v0.1.0"}]]'
            cli.check("publish")
            tip.assert_called_once_with("release-cli")
            with patch.dict(os.environ, GITHUB_ACTOR_ID="20"):
                cli.check("publish")
            for changes in [dict(REQUEST="cli-v0.1.1-beta.1"), dict(REQUEST=STABLE),
                            dict(ENABLE_CLI_RELEASES=""), dict(GITHUB_REF="refs/heads/other"),
                            dict(APPROVED_DIGEST=OLD), dict(GITHUB_ACTOR_ID="30"), dict(APPROVED_REVISION=SHA)]:
                with self.subTest(changes=changes), patch.dict(os.environ, changes), self.assertRaises(SystemExit):
                    cli.check("publish")
            remote = b'[[{"name":"cli-v0.1.0"}],[{"name":"cli-v0.1.2"}]]'
            with self.assertRaises(SystemExit):
                cli.check("publish")

    def test_cli_inventory(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            for file in ("LICENSE", "NOTICE"):
                (root / file).write_bytes((rc.ROOT / file).read_bytes())
            (root / "THIRD-PARTY-NOTICES.txt").write_text("notices")
            sums = []
            for platform in ("darwin", "linux", "windows"):
                for arch in ("amd64", "arm64"):
                    for binary in ("nudocs-hub", "hub"):
                        name = f"{binary}-{platform}-{arch}" + (".exe" if platform == "windows" else "")
                        (root / name).write_text(platform + arch)
                        sums.append(f"{rc.sha256(root / name)}  {name}\n")
            (root / "SHA256SUMS").write_text("".join(sums))
            self.assertEqual(len(cli.inventory(root)), 64)
            (root / name).write_text("altered")
            with self.assertRaisesRegex(SystemExit, "checksum"):
                cli.inventory(root)
            sums[-1] = f"{rc.sha256(root / name)}  {name}\n"
            (root / "SHA256SUMS").write_text("".join(sums))
            with self.assertRaisesRegex(SystemExit, "Aliases"):
                cli.inventory(root)
            (root / "extra").write_text("unexpected")
            with self.assertRaisesRegex(SystemExit, "inventory"):
                cli.inventory(root)


class OfflineRelease(unittest.TestCase):
    """Exercise the whole driver with all transport and build boundaries replaced."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.tag = STABLE
        self.tags = {"latest": OLD, "0.1.0": OLD}
        self.remote_tags = ["v0.1.0"]
        self.assets = {}
        self.draft = None
        self.events = []
        self.verified = True
        self.private = False
        self.protected = True
        self.test_failure = False
        self.failed_upload = None
        self.attempt = 0
        self.sha = TIP
        self.bad_checks = False
        self.skip_check = False
        self.fail_pull = False
        self.stale = False
        self.ancestor = True
        self.legacy = "disabled_manually"
        self.rules = ["creation", "update", "deletion"]
        self.main_rules = main_rules()
        self.bypass_fields = {"can_admins_bypass": False}
        self.only_main = "main"
        self.prevent_self = False
        self.ssh_verified = True
        self.verified_digest = DIGEST
        self.reviewer = 20
        self.review_state = "approved"
        self.review_target = "release"
        mocks = [
            patch.dict(os.environ, ENV, GITHUB_STEP_SUMMARY=str(self.tmp / "summary")),
            patch.object(rc, "check_codeowners"),
            patch.object(rc, "verify_compose_defaults"),
            patch.object(rc, "stable_evidence", return_value="beta run 456"),
            patch.object(rc, "api", self.api), patch.object(rc, "run", self.run_cmd),
            patch.object(rc, "registry_tags", lambda: set(self.tags)),
            patch.object(rc, "copy_verified", self.copy), patch.object(rc, "remote_digest", self.tags.__getitem__),
            patch.object(rc, "linux_manifests", return_value={"amd64": "sha256:" + "1" * 64, "arm64": "sha256:" + "2" * 64}),
            patch.object(rc, "build", self.build), patch("subprocess.run", side_effect=AssertionError("offline")),
        ]
        for mock in mocks:
            mock.start()
            self.addCleanup(mock.stop)

    def api(self, route, **fields):
        if route == "":
            return dict(id=rc.REPO_ID, visibility="private" if self.private else "public",
                        full_name=rc.REPO, default_branch="main")
        if route == "/branches/main":
            return {"protected": self.protected, "commit": {"sha": SHA if self.stale and self.events else TIP}}
        if route == "/rules/branches/main?per_page=100":
            return self.main_rules.copy()
        if route in ("/environments/release", "/environments/release-cli"):
            return dict(name=route.removeprefix("/environments/"), **self.bypass_fields,
                        deployment_branch_policy=dict(protected_branches=False, custom_branch_policies=True),
                        protection_rules=[dict(type="required_reviewers", prevent_self_review=self.prevent_self,
                            reviewers=[dict(type="User", reviewer=dict(id=x)) for x in (10, 20)])])
        if route in ("/environments/release/deployment-branch-policies?per_page=100",
                     "/environments/release-cli/deployment-branch-policies?per_page=100"):
            return dict(total_count=1, branch_policies=[dict(type="branch", name=self.only_main)])
        if route.startswith("/actions/workflows?"):
            return dict(total_count=len(rc.LEGACY_IDS), workflows=[dict(id=n, path="prior", state=self.legacy) for n in rc.LEGACY_IDS])
        if route.startswith("/actions/runs?branch=main"):
            return dict(total_count=2, workflow_runs=[
                dict(id=n, path=name, head_branch="main", head_sha=self.sha, status="completed",
                     event=event, conclusion="failure" if self.bad_checks else "success")
                for name,n,event in [("dynamic/github-code-scanning/codeql", 8, "dynamic"),
                                     (".github/workflows/sandbox-controls.yml", 9, "workflow_dispatch")]])
        if route.startswith("/actions/runs/8/jobs"):
            return {"jobs": [dict(name="Analyze ("+lang+")", status="completed", conclusion="success")
                             for lang in ("actions","go","javascript-typescript")]}
        if route.startswith("/actions/runs/9/jobs"):
            return {"jobs": [dict(name="Sandbox isolation controls (Chromium, Firefox, WebKit)", status="completed", conclusion="success")]}
        if route.startswith("/rulesets"):
            data = ref_rules()
            data["/rulesets/12"]["rules"] = [dict(type=name) for name in self.rules]
            return data[route]
        if route == "/actions/runs/202/approvals":
            return [dict(user=dict(id=self.reviewer), state=self.review_state,
                         environments=[dict(name=self.review_target)])]
        if route.startswith("/git/ref/tags/"):
            return {"object": {"type": "tag", "sha": TAG_OBJECT}}
        if route == "/git/tags/" + TAG_OBJECT:
            return {"tag": self.tag, "verification": {"verified": self.verified,
                    "signature": "-----BEGIN SSH SIGNATURE-----"},
                    "object": {"type": "commit", "sha": self.sha}}
        if route.startswith("/actions/workflows/ci.yml/runs?"):
            return {"workflow_runs": [dict(head_sha=self.sha, head_branch="main", event="push", id=4,
                                            status="completed", conclusion="failure" if self.test_failure else "success")]}
        if route.startswith("/actions/runs/4/jobs"):
            return {"jobs": [dict(name=name, status="completed", conclusion="success") for name in rc.CHECKS
                             if not (self.skip_check and name == "Hub tests")]}
        if route == "/releases/3":
            if set(fields) == {"body"}:
                self.assertTrue(self.draft["draft"])
                self.assertEqual(set(self.assets), {rc.ARCHIVE, rc.CHECKSUM})
                self.draft.update(fields)
                return self.draft
            if fields:
                self.events.append("publish")
                self.assertEqual(fields["make_latest"], "false" if self.tag == BETA else "true")
                self.draft.update(fields)
            return self.draft
        if route == "/releases/latest":
            return self.draft
        self.fail(route)

    def run_cmd(self, *args, **kwargs):
        if args[:2] == ("git", "-c"):
            self.assertEqual(args[-2:], ("verify-tag", TAG_OBJECT))
            if not self.ssh_verified:
                raise subprocess.CalledProcessError(1, "git")
            return b""
        if args[:2] == ("git", "show"):
            return b"1735689600\n"
        if args[:2] == ("git", "for-each-ref"):
            return b"Release signer\n"
        if args[:2] == ("git", "tag"):
            return b"v0.1.0\n"
        if args[:2] == ("git", "rev-parse"):
            return (TIP if args[2] == "HEAD" else TAG_OBJECT).encode()
        if args[:2] == ("git", "merge-base"):
            if not self.ancestor:
                raise subprocess.CalledProcessError(1, "git")
            return b""
        if args[:2] == ("git", "archive"):
            stream = io.BytesIO()
            with tarfile.open(fileobj=stream, mode="w") as archive:
                payload = b"## [0.2.0] - 2026-12-18\nStable notes\n## [0.3.0-beta.1] - 2026-12-19\nBeta notes"
                info = tarfile.TarInfo("CHANGELOG.md")
                info.size = len(payload)
                archive.addfile(info, io.BytesIO(payload))
            return stream.getvalue()
        if args[:3] == ("gh", "api", "--paginate"):
            if args[-1].endswith("/tags?per_page=100"):
                return json.dumps([[{"name": tag} for tag in self.remote_tags]]).encode()
            return json.dumps([[self.draft] if self.draft else []]).encode()
        if args[:2] == ("gh", "api") and "/releases/assets/" in args[-1]:
            kwargs["output"].write(self.assets[args[-1].split("/")[-1]])
            return
        if args[:3] == ("gh", "release", "create"):
            self.events.append("draft")
            self.assertIn("--draft", args)
            self.draft = dict(id=3, draft=True, tag_name=args[3], assets=[],
                              prerelease="--prerelease=true" in args, body=kwargs["stdin"].decode())
            return
        if args[:3] == ("gh", "release", "upload"):
            name = args[-1].name
            if self.failed_upload == name:
                raise ConnectionError()
            self.assertNotIn(name, self.assets)
            self.assets[name] = args[-1].read_bytes()
            self.draft["assets"].append(dict(name=name, state="uploaded", id=name,
                                              digest="sha256:" + rc.sha256(args[-1])))
            return
        if args[0] == "node" or args[:2] == ("skopeo", "login"):
            return
        if args[0] == rc.sys.executable:
            self.events.append("verify")
            return ("digest=" + self.verified_digest).encode()
        if args[:2] == ("docker", "pull"):
            digit = "1" if args[3] == "linux/amd64" else "2"
            self.assertEqual(args[4], rc.IMAGE + "@sha256:" + digit * 64)
            if self.fail_pull:
                raise ConnectionError()
            self.events.append("pull " + args[3])
            return
        if args[:2] == ("docker", "run"):
            return
        self.fail(args)

    def build(self, t, src, archive):
        self.events.append("build")
        archive.write_bytes(b"fixture")

    def copy(self, source, tag):
        self.events.append("write " + tag)
        self.tags[tag] = DIGEST

    def dispatch(self):
        self.attempt += 1
        folder = self.tmp / str(self.attempt)
        folder.mkdir()
        out = folder / "outputs"
        with patch.dict(os.environ, RUNNER_TEMP=str(folder), GITHUB_OUTPUT=str(out)):
            build = folder / "prepare"
            build.mkdir()
            rc.prepare(self.tag, build)
            outputs = dict(item.split("=", 1) for item in out.read_text().splitlines())
            publish = folder / "publish"
            publish.mkdir()
            with patch.dict(os.environ, APPROVED_VERSION=outputs["version"], APPROVED_REVISION=outputs["revision"],
                            APPROVED_DIGEST=outputs["digest"]), patch.object(rc, "build", side_effect=AssertionError):
                rc.release(self.tag, publish)

    def test_stable_order_and_replay(self):
        self.dispatch()
        self.assertEqual(self.events, ["build", "verify", "verify", "draft", "write 0.2.0", "pull linux/amd64",
                                       "pull linux/arm64", "publish", "write latest"])
        self.events.clear()
        self.dispatch()
        self.assertEqual(self.events, ["verify", "pull linux/amd64", "pull linux/arm64"])

    def test_beta_never_promotes_latest(self):
        self.tag = BETA
        self.dispatch()
        self.assertTrue(self.draft["prerelease"])
        self.assertEqual(self.tags["latest"], OLD)
        self.assertEqual(self.tags["beta"], DIGEST)

    def test_superseded_beta_stops_before_build(self):
        self.remote_tags.append("v0.3.0")
        self.tag = BETA
        with self.assertRaisesRegex(SystemExit, "older version"):
            self.dispatch()
        self.assertEqual(self.events, [])

    def test_beta_retry_and_superseded_repair(self):
        self.tag = BETA
        self.remote_tags.append(BETA)
        self.fail_pull = True
        with self.assertRaises(ConnectionError):
            self.dispatch()
        self.fail_pull = False
        self.dispatch()
        self.assertEqual(self.events.count("build"), 1)
        self.assertEqual(self.events.count("write " + BETA[1:]), 1)
        self.assertEqual(self.tags.pop("beta"), DIGEST)
        self.remote_tags.append("v0.3.0-beta.2")
        with patch.dict(os.environ, REPAIR_ALIAS_FROM="absent", RESUME_DIGEST=DIGEST), \
                self.assertRaisesRegex(SystemExit, "older version"):
            rc.repair_target(BETA)

    def test_changed_release_identity_blocks_notes_and_upload_to_registry(self):
        patches = []
        def changed(route, **fields):
            if fields:
                patches.append(fields)
            response = self.api(route, **fields)
            if route == "/releases/3" and not fields:
                return dict(response, tag_name="v1.0.0")
            return response
        with patch.object(rc, "api", side_effect=changed), self.assertRaises(SystemExit):
            self.dispatch()
        self.assertEqual(patches, [])
        self.assertNotIn("write 0.2.0", self.events)

    def test_checks_must_be_for_exact_source(self):
        for field, value in [("head_branch","other"),("head_sha",SHA),("status","in_progress")]:
            def mismatch(route):
                res = self.api(route)
                if route.startswith("/actions/runs?branch=main"):
                    res["workflow_runs"][0][field] = value
                return res
            with self.subTest(field=field), patch.object(rc, "api", side_effect=mismatch), self.assertRaises(SystemExit):
                rc.validate_release_checks(TIP)

    def test_no_publish_without_trusted_source(self):
        for attr, prohibited in (("private", True), ("protected", False), ("verified", False), ("ancestor", False),
                                 ("skip_check", True), ("test_failure", True), ("legacy", "active"),
                                 ("ssh_verified", False), ("rules", ["update", "deletion"])):
            previous = getattr(self, attr)
            setattr(self, attr, prohibited)
            with self.subTest(attr=attr), self.assertRaises((SystemExit, subprocess.CalledProcessError)):
                self.dispatch()
            self.assertEqual(self.events, [])
            setattr(self, attr, previous)

    def test_governance_required_before_build(self):
        for changes in (dict(main_rules=main_rules()[:-1]), dict(prevent_self=True),
                        dict(bypass_fields={"can_admins_bypass": True}),
                        dict(only_main="*")):
            with self.subTest(changes=changes), patch.multiple(self, **changes), self.assertRaises(SystemExit):
                self.dispatch()
            self.assertFalse(self.events)

    def test_both_environments_require_explicit_false_for_admin_bypass(self):
        for environment in ("release", "release-cli"):
            self.assertEqual(rc.main_tip(environment), TIP)
            for fields in ({}, {"can_admins_bypass": True}, {"can_admins_bypass": None},
                           {"can_admins_bypass": 0}, {"can_admins_bypass": "false"}):
                with self.subTest(environment=environment, fields=fields), \
                        patch.object(self, "bypass_fields", fields), self.assertRaisesRegex(SystemExit, "bypass"):
                    rc.main_tip(environment)
        self.assertFalse(self.events)

    def test_both_publishers_stop_on_any_unretired_legacy_id(self):
        for identity in sorted(rc.LEGACY_IDS):
            def drift(route, **fields):
                result = self.api(route, **fields)
                if route.startswith("/actions/workflows?"):
                    for workflow in result["workflows"]:
                        if workflow["id"] == identity:
                            workflow["state"] = "active"
                return result
            with self.subTest(active_id=identity), patch.object(rc, "api", side_effect=drift):
                with self.assertRaisesRegex(SystemExit, "Retire"):
                    self.dispatch()
                with patch.dict(os.environ, ENABLE_CLI_RELEASES="true", REQUEST="cli-v0.1.1"), \
                        self.assertRaisesRegex(SystemExit, "Retire"):
                    cli.check("preflight")
                self.assertEqual(self.events, [])

    def test_merge_rule_drift_after_preparation_stops_publication(self):
        def drift(route, **fields):
            result = self.api(route, **fields)
            if route.startswith("/rules/branches/") and self.events:
                result.pop()
            return result
        with patch.object(rc, "api", side_effect=drift), self.assertRaisesRegex(SystemExit, "main"):
            self.dispatch()
        self.assertFalse(any(s.startswith("write") for s in self.events))
        self.assertIsNone(self.draft)

    def test_stable_cannot_skip_beta(self):
        with patch.dict(os.environ, BETA_RUN_ID=""), self.assertRaises(SystemExit):
            rc.policy(os.environ)

    def test_changed_tip_during_build(self):
        self.stale = True
        with self.assertRaises(SystemExit):
            self.dispatch()
        self.assertIsNone(self.draft)

    def test_ancestor_tag_cannot_publish(self):
        self.sha = SHA
        with self.assertRaises(SystemExit):
            self.dispatch()
        self.assertEqual(self.events, [])

    def test_missing_or_failed_checks_cannot_publish(self):
        self.bad_checks = True
        with self.assertRaises(SystemExit):
            self.dispatch()
        self.assertEqual(self.events, [])
        self.assertEqual(self.tags["latest"], OLD)

    def test_either_owner_can_dispatch_and_approve_but_cannot_skip_approval(self):
        for actor in (10, 20):
            for environment in ("release", "release-cli"):
                with self.subTest(actor=actor, environment=environment):
                    with patch.object(rc, "api", return_value=[]), self.assertRaises(SystemExit):
                        rc.approved("202", environment, actor)
                    for reviewer in (10, 20):
                        approval = dict(state="approved", user=dict(id=reviewer),
                                        environments=[dict(name=environment)])
                        with patch.object(rc, "api", return_value=[approval]):
                            rc.approved("202", environment, actor)
                            with self.assertRaises(SystemExit):
                                rc.approved("202", environment, 30)

    def test_approval_is_bound_to_owner_and_environment(self):
        for change in ({"reviewer": 30}, {"review_target": "preview"},
                       {"review_state": "rejected"}):
            with self.subTest(change=change), patch.multiple(self, **change), self.assertRaises(SystemExit):
                self.dispatch()
            self.assertIsNone(self.draft)
            self.assertEqual(self.tags, {"latest": OLD, "0.1.0": OLD})

    def test_missing_workflow_token_cannot_fall_back_to_legacy_secret(self):
        with patch.dict(os.environ, GH_TOKEN="", OSS_PUBLISH_TOKEN="unused",
                        OSS_PUBLISH_USER="unused"), self.assertRaises(SystemExit):
            self.dispatch()
        self.assertIsNone(self.draft)
        self.assertEqual(self.tags["latest"], OLD)

    def test_skipped_analysis_cannot_pass(self):
        def skip(route):
            res = self.api(route)
            if route.startswith("/actions/runs/8/jobs"):
                res["jobs"][0]["conclusion"] = "skipped"
            return res
        with patch.object(rc, "api", side_effect=skip), self.assertRaises(SystemExit):
            rc.validate_release_checks(TIP)

    def test_resume_never_rebuilds_missing_bytes(self):
        with patch.dict(os.environ, RESUME_DIGEST=DIGEST), self.assertRaises(SystemExit):
            self.dispatch()
        self.assertNotIn("build", self.events)
        self.assertIsNone(self.draft)

    def test_existing_archive_must_match_the_approved_index(self):
        self.failed_upload = rc.CHECKSUM
        with self.assertRaises(ConnectionError):
            self.dispatch()
        self.failed_upload = None
        with patch.dict(os.environ, RESUME_DIGEST=OLD), self.assertRaises(SystemExit):
            self.dispatch()
        self.assertNotIn("publish", self.events)
        self.assertEqual(self.tags["latest"], OLD)

    def test_handoff_bound_to_revision_version_and_digest(self):
        for key in ("APPROVED_REVISION", "APPROVED_VERSION", "APPROVED_DIGEST"):
            self.attempt += 1
            folder = self.tmp / str(self.attempt)
            folder.mkdir()
            staged = folder / "verified"
            staged.mkdir()
            (staged / rc.ARCHIVE).write_bytes(b"fixture")
            checksum = rc.sha256(staged / rc.ARCHIVE)
            (staged / rc.CHECKSUM).write_text(f"{checksum}  {rc.ARCHIVE}\n")
            data = dict(APPROVED_REVISION=TIP, APPROVED_VERSION="0.2.0", APPROVED_DIGEST=DIGEST,
                        RUNNER_TEMP=str(folder))
            data[key] = "changed"
            with patch.dict(os.environ, data), self.assertRaises(SystemExit):
                rc.release(self.tag, folder)
            self.assertIsNone(self.draft)
            self.assertEqual(self.tags["latest"], OLD)

    def test_skip_restored_archive_if_digest_unknown_or_mismatched(self):
        self.tags["0.2.0"] = OLD
        with patch.dict(os.environ, RESUME_DIGEST=DIGEST), self.assertRaises(SystemExit):
            self.dispatch()
        self.assertEqual(self.events, [])
        self.assertIsNone(self.draft)

    def test_repair_interrupted_alias_without_rebuilding_or_republishing(self):
        def fail_last(source, tag):
            if tag == "latest":
                raise ConnectionError()
            self.copy(source, tag)
        with patch.object(rc, "copy_verified", fail_last), self.assertRaises(ConnectionError):
            self.dispatch()
        self.assertFalse(self.draft["draft"])
        self.assertEqual(self.tags["latest"], OLD)
        self.dispatch()
        self.assertEqual(self.events.count("publish"), 1)
        self.assertEqual(self.events.count("build"), 1)
        self.assertEqual(self.events.count("write 0.2.0"), 1)
        self.assertEqual(self.tags["latest"], DIGEST)

    def test_repair_only_after_approved_publication(self):
        self.dispatch()
        self.tags["latest"] = OLD
        self.events.clear()
        env = dict(ENABLE_OSS_REPAIR="true", REPAIR_ALIAS_FROM=OLD, RESUME_DIGEST=DIGEST,
                   APPROVED_DIGEST=DIGEST, APPROVED_VERSION="0.2.0", APPROVED_REVISION=TIP)
        with patch.dict(os.environ, env):
            self.assertEqual(rc.policy(os.environ), STABLE)
            with patch.dict(os.environ, ENABLE_OSS_REPAIR=""), self.assertRaises(SystemExit):
                rc.policy(os.environ)
            with patch.dict(self.draft, draft=True), self.assertRaises(SystemExit):
                rc.repair_target(STABLE)
            with patch.dict(self.tags, latest=DIGEST), self.assertRaises(SystemExit):
                rc.repair_target(STABLE)
            with patch.dict(self.tags, {"0.2.1": OLD}), self.assertRaises(SystemExit):
                rc.repair_target(STABLE)
            with patch.object(self, "reviewer", 30), self.assertRaises(SystemExit):
                rc.repair_alias(STABLE, self.tmp, "publish")
            with patch.dict(os.environ, GITHUB_OUTPUT=str(self.tmp / "repair-plan")):
                rc.repair_alias(STABLE, self.tmp, "prepare")
            self.assertEqual(self.events, [])
            # Main advanced to TIP, but the original tag and public archive are verified against SHA.
            with patch.object(rc, "verified_tag", return_value=(SHA, "approved")), \
                    patch.object(rc, "validate_ci") as ci, patch.object(rc, "validate_release_checks"), \
                    patch.dict(os.environ, APPROVED_REVISION=SHA):
                rc.repair_alias(STABLE, self.tmp, "publish")
                ci.assert_any_call(TIP)
                ci.assert_any_call(SHA)
            self.assertEqual(self.events, ["verify", "pull linux/amd64", "pull linux/arm64", "write latest"])

    def test_missing_sandbox_blocks(self):
        def missing(route):
            res = self.api(route)
            if route.startswith("/actions/runs?branch=main"):
                res["workflow_runs"].pop()
                res["total_count"] = 1
            return res
        with patch.object(rc, "api", side_effect=missing), self.assertRaises(SystemExit):
            rc.validate_release_checks(TIP)

    def test_empty_draft_retry_accepts_rebuilt_attestation(self):
        self.failed_upload = rc.ARCHIVE
        # The first attempt verifies a different index than the next build.
        with patch.object(self, "verified_digest", OLD):
            with self.assertRaises(ConnectionError):
                self.dispatch()
        self.assertEqual(self.assets, {})
        self.assertNotIn(OLD, self.draft["body"])
        self.failed_upload = None
        self.dispatch()
        self.assertIn(DIGEST, self.draft["body"])
        self.assertEqual(self.tags["latest"], DIGEST)

    def test_preserve_manual_draft_edits(self):
        self.failed_upload = rc.ARCHIVE
        with self.assertRaises(ConnectionError):
            self.dispatch()
        self.draft["body"] = "External edit"
        self.failed_upload = None
        with self.assertRaises(SystemExit):
            self.dispatch()
        self.assertEqual(self.draft["body"], "External edit")
        self.assertNotIn("publish", self.events)

    def test_retry_partial_upload(self):
        self.failed_upload = rc.CHECKSUM
        with self.assertRaises(ConnectionError):
            self.dispatch()
        self.assertTrue(self.draft["draft"])
        self.assertNotIn("0.2.0", self.tags)
        self.failed_upload = None
        with patch.dict(os.environ, RESUME_DIGEST=DIGEST):
            self.dispatch()
        self.assertEqual(self.events.count("build"), 1)

    def test_anonymous_failure_keeps_draft_and_old_alias(self):
        self.fail_pull = True
        with self.assertRaises(ConnectionError):
            self.dispatch()
        self.assertTrue(self.draft["draft"])
        self.assertEqual(self.tags["latest"], OLD)
        self.fail_pull = False
        self.dispatch()
        self.assertEqual(self.events.count("write 0.2.0"), 1)

    def test_runtime_failure_blocks_publication_and_alias(self):
        with patch.object(rc, "check_runtime", side_effect=RuntimeError("worker unavailable")):
            with self.assertRaises(RuntimeError):
                self.dispatch()
        self.assertTrue(self.draft["draft"])
        self.assertNotIn("publish", self.events)
        self.assertNotIn("write latest", self.events)

    def test_reject_digest_collision(self):
        self.dispatch()
        self.tags["0.2.0"] = OLD
        with self.assertRaises(SystemExit):
            self.dispatch()
        self.assertEqual(self.tags["0.2.0"], OLD)

    def test_reject_modified_archive(self):
        self.dispatch()
        self.assets[rc.ARCHIVE] = b"changed"
        with self.assertRaises(SystemExit):
            self.dispatch()

    def test_block_release_behind_a_newer_main_tag(self):
        with patch.object(rc, "run", side_effect=lambda *args: b"v1.1.0\n" if args[0] == "git" else b"[[]]"):
            with self.assertRaises(SystemExit):
                rc.release_state(rc.target(STABLE, SHA), set())

    def test_stale_compose_pin_blocks_beta_before_build(self):
        self.tag = BETA
        with patch.object(rc, "verify_compose_defaults", side_effect=SystemExit("stale pin")) as check:
            with self.assertRaisesRegex(SystemExit, "stale pin"):
                self.dispatch()
            check.assert_called_once_with(self.tmp / "1" / "prepare/source", self.tag[1:])
            self.assertEqual(self.events, [])

    def test_compose_pins_rechecked_before_stable_publication(self):
        with patch.object(rc, "verify_compose_defaults",
                          side_effect=[None, SystemExit("stale pin")]) as check:
            with self.assertRaisesRegex(SystemExit, "stale pin"):
                self.dispatch()
            self.assertEqual([call.args for call in check.call_args_list],
                             [(self.tmp / "1" / stage / "source", STABLE[1:]) for stage in ("prepare", "publish")])
            self.assertIsNone(self.draft)

    def test_hygiene_checks_the_selected_commit(self):
        with patch.object(rc, "run", wraps=self.run_cmd) as runner:
            self.dispatch()
        checks = [c.kwargs["cwd"] for c in runner.call_args_list if c.args[0] == "node"]
        self.assertTrue(checks)
        self.assertEqual(checks, [self.tmp / "1" / stage / "source" for stage in ("prepare", "publish")])


if __name__ == "__main__":
    unittest.main()
