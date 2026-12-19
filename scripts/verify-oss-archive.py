"""Verify BuildKit's multi-platform OCI export before releasing it.

Reads members in place. The digest written to stdout is the index a registry
must preserve, including the build attestations, not the transport tar digest.
"""
import hashlib
import io
import json
from pathlib import Path
import sys
import tarfile


def require(ok, message):
    if not ok:
        raise ValueError(message)


def digest(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def check_runtime_metadata(config, revision, version):
    labels = config["Labels"]
    require(labels["org.opencontainers.image.version"] == version, "Wrong release version")
    require(labels["org.opencontainers.image.source"] ==
            "https://github.com/nutrient-io/nudocs-hub", "Wrong source repository")
    for key, expected in (("APP_VERSION", version), ("GIT_SHA", revision[:7])):
        entries = [v for v in config["Env"] if v.startswith(key + "=")]
        require(entries == [key + "=" + expected], "Wrong or ambiguous runtime " + key)


def check_image(archive, revision, version=None):
    members = {m.name.removeprefix("./"): m for m in archive if m.isfile()}

    def read(name):
        return archive.extractfile(members[name]).read()

    def blob(desc):
        algorithm, sep, value = desc["digest"].partition(":")
        require(algorithm == "sha256" and sep, "Expected a SHA-256 descriptor")
        data = read("blobs/sha256/" + value)
        require(len(data) == desc["size"] and digest(data) == desc["digest"], "Bad OCI blob")
        return data

    require(json.loads(read("oci-layout"))["imageLayoutVersion"] == "1.0.0", "Invalid layout")
    index = read("index.json")
    entries = json.loads(index)["manifests"]
    if len(entries) == 1 and "index" in entries[0]["mediaType"]:
        index = blob(entries[0])
        entries = json.loads(index)["manifests"]

    machines = {}
    attestations = []
    for entry in entries:
        manifest = json.loads(blob(entry))
        config = json.loads(blob(manifest["config"]))
        platform = entry["platform"]
        if platform["os"] == "unknown":
            annotations = entry["annotations"]
            require(annotations["vnd.docker.reference.type"] == "attestation-manifest", "Unexpected manifest")
            attestations.append(annotations["vnd.docker.reference.digest"])
            for layer in manifest["layers"]:
                blob(layer)
            continue
        arch = platform["architecture"]
        require(platform["os"] == config["os"] == "linux" and config["architecture"] == arch, "Wrong platform")
        require(arch not in machines, "Duplicate platform")
        machines[arch] = entry["digest"]
        labels = config["config"]["Labels"]
        require(labels["org.opencontainers.image.revision"] == revision, "Wrong revision")
        require(labels["org.opencontainers.image.licenses"] == "Apache-2.0", "Wrong license")
        if version is not None:
            check_runtime_metadata(config["config"], revision, version)
        files = {}
        for layer in manifest["layers"]:
            with tarfile.open(fileobj=io.BytesIO(blob(layer)), mode="r|*") as fs:
                for item in fs:
                    path = item.name.removeprefix("./")
                    require(not any(key in path.lower() for key in
                            ("nutrient-sdk", "nutrient-viewer", "pspdfkit", "baseline-ui", "document-authoring")),
                            "Unexpected Viewer asset in " + path)
                    if item.isfile() and path in {"app/LICENSE", "app/NOTICE", "app/THIRD-PARTY-NOTICES.md",
                                                  "app/apps/web/dist/viewer-edition.json"}:
                        files[path] = fs.extractfile(item).read()
        require(json.loads(files["app/apps/web/dist/viewer-edition.json"])["nutrientViewers"] is False,
                "Viewer enabled")
        for name in ("LICENSE", "NOTICE"):
            require(files["app/" + name] == Path(name).read_bytes(), "Wrong " + name)
        notices = files["app/THIRD-PARTY-NOTICES.md"]
        require(b"## react - " in notices and b"## @tanstack/react-query - " in notices
                and b"@nutrient-sdk/" not in notices, "Unexpected web notices")
        print("Verified linux/" + arch, entry["digest"], file=sys.stderr)
    require(set(machines) == {"amd64", "arm64"}, "Both architectures required")
    require(sorted(attestations) == sorted(machines.values()), "One attestation required per platform")
    return digest(index)


if __name__ == "__main__":
    with tarfile.open(sys.argv[1]) as archive:
        print("digest=" + check_image(archive, sys.argv[2], *sys.argv[3:]))
