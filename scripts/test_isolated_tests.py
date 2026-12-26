"""Fixture safety checks. Set HUB_TEST_LIVE=1 to include concurrent Docker projects."""

from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from urllib.parse import urlsplit

import isolated_tests as runner
from isolated_tests import check_env, render, validate


ROOT = Path(__file__).resolve().parents[1]
PROJECTS = ("nhub-test-" + "a" * 16, "nhub-test-" + "b" * 16)


class IsolatedTests(unittest.TestCase):
    def test_project_names_alone_do_not_isolate_development_volumes(self):
        for project in PROJECTS:
            with self.subTest(project=project):
                stock = json.loads(subprocess.check_output([
                    "docker", "compose", "-p", project, "-f", "docker-compose.yml",
                    "config", "--format", "json",
                ], cwd=ROOT))
                for name in ("artifact-hub-pgdata", "artifact-hub-objectdata"):
                    self.assertEqual(stock["volumes"][name]["name"], name)
                with self.assertRaises(RuntimeError):
                    validate(stock, project)

    def test_test_overlay_removes_persistent_storage(self):
        for project in PROJECTS:
            with self.subTest(project=project):
                model = render(project)
                validate(model, project)
                self.assertFalse(model.get("volumes"))
                services = model["services"]
                self.assertEqual(set(services), {"postgres", "pgbouncer", "objectstore"})
                self.assertEqual(services["postgres"]["tmpfs"], ["/var/lib/postgresql/data"])
                self.assertEqual(services["objectstore"]["tmpfs"], ["/data"])

    def test_unsafe_changes_to_an_otherwise_isolated_model(self):
        project = PROJECTS[0]
        safe = render(project)
        volume = {"type": "volume", "source": "artifact-hub-pgdata", "target": "/var/lib/postgresql/data"}
        bind = {"type": "bind", "source": "/tmp", "target": "/other"}
        for path, value in (
            (("volumes",), {"stray": {"name": "artifact-hub-objectdata"}}),
            (("services", "postgres", "volumes"), [volume]),
            (("services", "objectstore", "volumes"), [bind]),
            (("services", "pgbouncer", "volumes"), [bind]),
            (("services", "postgres", "ports", 0, "published"), "54329"),
            (("services", "pgbouncer", "environment", "DB_HOST"), "artifact-hub-postgres"),
            (("services", "postgres", "container_name"), "artifact-hub-postgres"),
            (("services", "extra"), {"image": "postgres:16"}),
            (("configs", "objectstore-s3-identities"), {"file": "/tmp/untrusted.json"}),
        ):
            with self.subTest(path=path):
                model = deepcopy(safe)
                node = model
                for key in path[:-1]:
                    node = node[key]
                node[path[-1]] = value
                with self.assertRaises(RuntimeError):
                    validate(model, project)

    def test_refuses_inherited_endpoints(self):
        check_env({})
        for key in ("DATABASE_URL", "TEST_DATABASE_URL", "TEST_PGBOUNCER_URL", "TEST_S3_ENDPOINT"):
            with self.subTest(key=key), self.assertRaises(RuntimeError):
                check_env({key: "https://external.invalid"})


    def test_wrong_mount_or_owner_cannot_start_or_remove_containers(self):
        project = PROJECTS[0]
        container = {
            "Id": "test-id",
            "Config": {"Labels": {runner.PROJECT: project, runner.OWNER: project, runner.SERVICE: "postgres"}},
            "HostConfig": {"NetworkMode": project + "_default", "Tmpfs": {runner.DATA["postgres"]: ""},
                           "PortBindings": {"5432/tcp": [{"HostIp": "127.0.0.1", "HostPort": ""}]}},
            "Mounts": [],
        }
        self.assertEqual(runner.verify_container(container, project, False), "postgres")
        for mutation in ("volume", "bind", "owner"):
            info = deepcopy(container)
            if mutation == "owner":
                info["Config"]["Labels"][runner.OWNER] = PROJECTS[1]
            else:
                info["Mounts"] = [{"Type": mutation, "Name": "artifact-hub-pgdata",
                                   "Destination": runner.DATA["postgres"]}]
            with self.subTest(mutation=mutation), patch.object(runner, "resources", return_value=["test-id"]), \
                    patch.object(runner, "docker", return_value=json.dumps([info])) as docker:
                with self.assertRaises(RuntimeError):
                    runner.cleanup(project, False)
                docker.assert_called_once_with("inspect", "test-id")

    def test_stopped_foreign_container_blocks_volume_removal(self):
        project = PROJECTS[0]
        volume = project + "_postgres"
        labels = {runner.PROJECT: project, runner.OWNER: project}
        data = [{"Driver": "local", "Labels": labels, "Options": None}]
        for wrong_owner in (False, True):
            if wrong_owner:
                labels[runner.OWNER] = "other"
            with patch.object(runner, "resources", side_effect=[[], [], [volume]]), \
                    patch.object(runner, "docker", side_effect=[json.dumps(data), "stopped-id"]) as docker:
                with self.assertRaises(RuntimeError):
                    runner.cleanup(project, True)
                self.assertFalse(any("rm" in call.args for call in docker.call_args_list))
                if not wrong_owner:
                    docker.assert_called_with("ps", "-aq", "--no-trunc", "--filter", "volume=" + volume)

    def test_exhausted_pool_and_partial_create_never_start(self):
        def fail_create(*args, **kwargs):
            if args[0] == "context":
                return "unix:///local"
            if "create" in args:
                raise RuntimeError("address pools exhausted")
            raise AssertionError("unexpected Docker call")

        with patch.dict(os.environ, {}, clear=True), patch.object(runner, "prepare", return_value={}), \
                patch.object(runner, "resources", return_value=[]), \
                patch.object(runner, "docker", side_effect=fail_create), patch.object(runner, "cleanup") as clean:
            with self.assertRaisesRegex(RuntimeError, "address pools exhausted"):
                runner.launch(["unused"])
            clean.assert_called_once()

    def test_health_check_refuses_to_run_against_a_non_loopback_port(self):
        row = {"Id": "pg", "State": {"Running": True, "Health": {"Status": "healthy"}},
               "NetworkSettings": {"Ports": {"5432/tcp": [{"HostIp": "0.0.0.0", "HostPort": "30123"}]}}}
        with patch.object(runner, "docker", return_value=json.dumps([row])):
            with self.assertRaisesRegex(RuntimeError, "Unsafe published port"):
                runner.wait_for_ports({"postgres": "pg"})

    def test_interrupt_stops_descendants_before_returning(self):
        with tempfile.TemporaryDirectory() as directory:
            marker = Path(directory) / "state"
            worker = """
import signal, sys, time
from pathlib import Path
flag = Path(sys.argv[1])
def stop(*_):
    flag.write_text("stopped")
    sys.exit(0)
signal.signal(signal.SIGTERM, stop)
flag.write_text("ready")
time.sleep(20)
"""
            parent = "import subprocess,sys;subprocess.run([sys.executable,'-c',*sys.argv[1:]])"
            args = [sys.executable, "-c", parent, worker, str(marker)]
            # Interrupt only the launcher, leaving it responsible for its child group.
            code = ("import isolated_tests as r,signal,sys; "
                    "signal.signal(signal.SIGTERM,signal.default_int_handler); "
                    "r.run_tests(sys.argv[1:],r.os.environ)")
            proc = subprocess.Popen([sys.executable, "-B", "-c", code, *args],
                                    cwd=ROOT / "scripts", stderr=subprocess.DEVNULL)
            try:
                for _ in range(100):
                    if marker.exists() and marker.read_text() == "ready":
                        break
                    time.sleep(0.05)
                self.assertTrue(marker.exists())
                proc.terminate()
                proc.wait(timeout=10)
                self.assertEqual(marker.read_text(), "stopped")
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait()

    @unittest.skipUnless(os.getenv("HUB_TEST_LIVE") == "1", "requires local Docker")
    def test_two_real_projects_and_failure_cleanup(self):
        # Avoid relying on a single successful process exit as evidence of isolation.
        barrier = threading.Barrier(2, timeout=120)
        seen = {}
        real_run = runner.run_tests

        def exercise(command, env):
            project = env["HUB_TEST_PROJECT"]
            ports = {urlsplit(env[key]).port for key in
                     ("TEST_DATABASE_URL", "TEST_PGBOUNCER_URL", "TEST_S3_ENDPOINT")}
            self.assertEqual(len(ports), 3)
            seen[project] = ports
            barrier.wait()
            return real_run(command, env)

        def run(rehearsal):
            subnet = os.getenv("HUB_TEST_SECOND_SUBNET" if rehearsal else "HUB_TEST_SUBNET")
            return runner.launch([sys.executable, "-c", "raise SystemExit(17)"], rehearsal, subnet)

        with patch.object(runner, "run_tests", side_effect=exercise), ThreadPoolExecutor(2) as pool:
            self.assertEqual(list(pool.map(run, [False, True])), [17, 17])
        self.assertEqual(len(seen), 2)
        self.assertEqual(len(set.union(*seen.values())), 6)
        for project in seen:
            for kind in ("container", "network", "volume"):
                self.assertEqual(runner.resources(kind, project), [])


if __name__ == "__main__":
    unittest.main()
