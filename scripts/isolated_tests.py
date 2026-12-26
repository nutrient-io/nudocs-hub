"""Run a test command against fresh, local Docker services. Never manage the dev stack."""

import argparse
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import signal
import subprocess
import sys
import time
from urllib.parse import quote

ROOT = Path(__file__).resolve().parents[1]
PORTS = {"postgres": 5432, "pgbouncer": 5432, "objectstore": 8333}
DATA = {"postgres": "/var/lib/postgresql/data", "objectstore": "/data"}
CONFIG = "objectstore-s3-identities"
CONFIG_TARGET = "/etc/seaweedfs/s3.json"
OWNER = "io.nudocs.hub.test-run"
PROJECT = "com.docker.compose.project"
SERVICE = "com.docker.compose.service"


def require(ok, why):
    if not ok:
        raise RuntimeError(why)


def check_env(env):
    for key in ("DATABASE_URL", "TEST_DATABASE_URL", "TEST_PGBOUNCER_URL", "TEST_S3_ENDPOINT", "TEST_S3_BUCKET",
                "COMPOSE_FILE", "COMPOSE_PROJECT_NAME"):
        require(key not in env, f"Unset {key} before running isolated tests")
    require(env.get("DOCKER_HOST", "unix://").startswith("unix://"), "Use a local Docker socket")


def docker(*args, data=None, timeout=60):
    # Never echo rendered Compose, container environments or connection strings.
    result = subprocess.run(["docker", *args], input=data, text=True, cwd=ROOT,
                            capture_output=True, timeout=timeout)
    if result.returncode:
        reason = "Docker " + args[0] + " failed"
        if "address pools" in result.stderr:
            reason += ": address pools exhausted. Specify an unused private test subnet."
        raise RuntimeError(reason)
    return result.stdout.strip()


def compose(project):
    return ("compose", "--env-file", os.devnull, "-p", project)


def render(project):
    raw = docker(*compose(project), "-f", "docker-compose.yml", "-f", "docker-compose.test.yml",
                 "config", "--format", "json")
    model = json.loads(raw)
    validate(model, project)
    return model


def validate(model, project):
    require(re.fullmatch(r"nhub-test-[0-9a-f]{16}", project) and model["name"] == project,
            "Unexpected project")
    require(not model.get("volumes") and not model.get("secrets"), "Unexpected persistent storage")
    require(set(model["services"]) == PORTS.keys(), "Unexpected services")
    networks = model["networks"]
    require(set(networks) == {"default"} and networks["default"]["name"] == project + "_default"
            and set(networks["default"]) <= {"name", "ipam"} and not networks["default"].get("ipam"),
            "Unexpected network")
    configs = model["configs"]
    require(set(configs) == {CONFIG} and set(configs[CONFIG]) == {"name", "content"}
            and configs[CONFIG]["name"] == project + "_" + CONFIG,
            "Only the inline object store config is allowed")
    for name, service in model["services"].items():
        allowed = {"command", "entrypoint", "depends_on", "healthcheck", "environment",
                   "networks", "ports", "tmpfs", "image", "configs"}
        require(not set(service) - allowed, f"Unexpected fields or mounts on {name}")
        require(set(service["networks"]) == {"default"}, "Unexpected service network")
        expected = [DATA[name]] if name in DATA else []
        require(service.get("tmpfs", []) == expected, f"Unsafe data path on {name}")
        expected = [{"source": CONFIG, "target": CONFIG_TARGET}] if name == "objectstore" else []
        require(service.get("configs", []) == expected, "Unexpected config mount")
        ports = service["ports"]
        require(len(ports) == 1 and ports[0]["host_ip"] == "127.0.0.1"
                and ports[0]["target"] == PORTS[name] and not ports[0].get("published")
                and ports[0].get("protocol") == "tcp", f"Unexpected port for {name}")
    require(model["services"]["pgbouncer"]["environment"]["DB_HOST"] == "postgres",
            "PgBouncer must target the isolated Postgres service")


def prepare(project, rehearsal, subnet):
    model = render(project)
    network = model["networks"]["default"]
    if subnet:
        block = ipaddress.ip_network(subnet)
        require(block.version == 4 and 24 <= block.prefixlen <= 28 and any(
            block.subnet_of(ipaddress.ip_network(private))
            for private in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")
        ), "Use an unused private IPv4 subnet, /24 to /28")
        network["ipam"] = {"config": [{"subnet": str(block)}]}
    network["labels"] = {OWNER: project}
    for name, service in model["services"].items():
        service["labels"] = {OWNER: project}
        if rehearsal and name in DATA:
            # Only this opt-in mode needs data to survive a container restart.
            service.pop("tmpfs")
            model.setdefault("volumes", {})[name] = {
                "name": project + "_" + name, "labels": {OWNER: project},
            }
            service["volumes"] = [{"type": "volume", "source": name, "target": DATA[name]}]
    return model


def resources(kind, project):
    selector = f"label={PROJECT}={project}"
    if kind == "container":
        return docker("ps", "-aq", "--no-trunc", "--filter", selector).splitlines()
    return docker(kind, "ls", "--filter", selector, "--format", "{{.Name}}").splitlines()


def owned(labels, project):
    require(labels and labels.get(PROJECT) == labels.get(OWNER) == project,
            "Refusing to manage a resource with mismatched ownership")


def verify_container(info, project, rehearsal):
    labels = info["Config"]["Labels"]
    owned(labels, project)
    name = labels[SERVICE]
    require(name in PORTS, "Unexpected container")
    host = info["HostConfig"]
    require(host["NetworkMode"] == project + "_default" and not host.get("VolumesFrom")
            and not host.get("Privileged"), "Unexpected container settings")
    expected = {DATA[name]} if name in DATA else set()
    tmpfs = set(host.get("Tmpfs") or {})
    volumes = set()
    for mount in info["Mounts"]:
        target = mount["Destination"]
        if mount["Type"] == "tmpfs":
            tmpfs.add(target)
        elif mount["Type"] == "volume":
            require(mount["Name"] == project + "_" + name, "Unexpected volume name")
            volumes.add(target)
        else:
            require(name == "objectstore" and mount["Type"] == "bind" and not mount["RW"]
                    and target == CONFIG_TARGET, "Unexpected host mount")
    require(volumes == (expected if rehearsal else set()) and
            tmpfs == (set() if rehearsal else expected), f"Wrong storage for {name}")
    bindings = host["PortBindings"]
    key = f"{PORTS[name]}/tcp"
    require(set(bindings) == {key} and len(bindings[key]) == 1
            and bindings[key][0]["HostIp"] == "127.0.0.1"
            and bindings[key][0]["HostPort"] in ("", "0"), "Unsafe host port")
    return name


def inventory(project, rehearsal, partial=False):
    # Verify the whole set before starting or removing even one container.
    ids = resources("container", project)
    containers = {}
    for row in json.loads(docker("inspect", *ids)) if ids else []:
        name = verify_container(row, project, rehearsal)
        require(name not in containers, "Duplicate test service")
        containers[name] = row["Id"]
    networks = resources("network", project)
    volumes = resources("volume", project)
    expected = {project + "_" + name for name in DATA} if rehearsal else set()
    require(set(networks) <= {project + "_default"} and set(volumes) <= expected,
            "Unexpected test resources")
    if not partial:
        require(containers.keys() == PORTS.keys() and len(networks) == 1 and set(volumes) == expected,
                "Incomplete test project")
    for name in networks:
        network = json.loads(docker("network", "inspect", name))[0]
        owned(network["Labels"], project)
        require(set(network.get("Containers") or {}) <= set(ids), "Network has foreign containers")
    for name in volumes:
        volume = json.loads(docker("volume", "inspect", name))[0]
        owned(volume["Labels"], project)
        require(volume["Driver"] == "local" and not volume["Options"], "Unexpected storage driver")
        users = docker("ps", "-aq", "--no-trunc", "--filter", "volume=" + name).splitlines()
        require(set(users) <= {containers.get(name[len(project)+1:])}, "Test volume is shared")
    return containers, networks, volumes


def cleanup(project, rehearsal):
    containers, networks, volumes = inventory(project, rehearsal, partial=True)
    if containers:
        docker("rm", "-f", *containers.values())
    if networks:
        docker("network", "rm", *networks)
    if volumes:
        docker("volume", "rm", *volumes)


def wait_for_ports(containers):
    # Compose v2 start has no --wait. Check the IDs we inspected, with one deadline.
    deadline = time.monotonic() + 110
    while time.monotonic() < deadline:
        rows = json.loads(docker("inspect", *containers.values(), timeout=10))
        by_id = {row["Id"]: row for row in rows}
        ports = {}
        for name, container in containers.items():
            row = by_id[container]
            state = row["State"]
            require(state["Running"], f"Test service {name} exited")
            if state["Health"]["Status"] != "healthy":
                continue
            bound = row["NetworkSettings"]["Ports"][f"{PORTS[name]}/tcp"]
            require(len(bound) == 1 and bound[0]["HostIp"] == "127.0.0.1", "Unsafe published port")
            ports[name] = int(bound[0]["HostPort"])
        if ports.keys() == PORTS.keys():
            require(len(set(ports.values())) == len(ports), "Duplicate test ports")
            return ports
        time.sleep(1)
    raise RuntimeError("Timed out waiting for test services")


def run_tests(command, env):
    # pnpm spawns workers. Do not leave them using ports after teardown.
    child = subprocess.Popen(command, env=env, start_new_session=True)
    try:
        return child.wait()
    finally:
        try:
            os.killpg(child.pid, signal.SIGTERM)
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                child.poll()
                os.killpg(child.pid, 0)
                time.sleep(0.1)
            os.killpg(child.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        child.wait()


def launch(command, rehearsal=False, subnet=None):
    check_env(os.environ)
    require(docker("context", "inspect", "--format", "{{.Endpoints.docker.Host}}").startswith("unix://"),
            "Use a local Docker context")
    project = "nhub-test-" + secrets.token_hex(8)
    model = prepare(project, rehearsal, subnet)
    for kind in ("container", "network", "volume"):
        require(not resources(kind, project), "Test project already exists")
    if rehearsal:
        existing = set(docker("volume", "ls", "-q").splitlines())
        require(not any(v["name"] in existing for v in model["volumes"].values()), "Volume already exists")
    print("Isolated test project", project, flush=True)
    try:
        # Use the validated model, never reread an override between validation and creation.
        docker(*compose(project), "-f", "-", "create", "--no-build", "--no-recreate",
               data=json.dumps(model), timeout=240)
        containers, _, _ = inventory(project, rehearsal)
        # Compose injects its inline object store config at start. Never call up here:
        # start cannot recreate the verified containers or apply new mounts.
        docker(*compose(project), "-f", "-", "start", data=json.dumps(model), timeout=130)
        ports = wait_for_ports(containers)
        require(inventory(project, rehearsal)[0] == containers, "Test container changed during startup")
        pg = model["services"]["postgres"]["environment"]
        auth = quote(pg["POSTGRES_USER"], safe="") + ":" + quote(pg["POSTGRES_PASSWORD"], safe="")

        def url(service):
            return f"postgres://{auth}@127.0.0.1:{ports[service]}/" + quote(pg["POSTGRES_DB"], safe="")

        env = dict(os.environ, HUB_TEST_PROJECT=project,
                   TEST_DATABASE_URL=url("postgres"), TEST_PGBOUNCER_URL=url("pgbouncer"),
                   TEST_S3_ENDPOINT=f"http://127.0.0.1:{ports['objectstore']}")
        return run_tests(command, env)
    finally:
        cleanup(project, rehearsal)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rehearsal", action="store_true", help="Keep data across restarts during this run")
    parser.add_argument("--subnet", default=os.environ.get("HUB_TEST_SUBNET"))
    parser.add_argument("command", nargs="+")
    args = parser.parse_args()
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    try:
        sys.exit(launch(args.command, args.rehearsal, args.subnet))
    except (OSError, RuntimeError, subprocess.TimeoutExpired, KeyboardInterrupt) as error:
        sys.exit(str(error) or "Interrupted")
