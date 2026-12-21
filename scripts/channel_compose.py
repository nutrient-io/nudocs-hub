"""Check the Hub image a user will get from each signed Compose file."""

import json
import os
import subprocess


def verify_compose_defaults(src, version):
    # The stable tag must carry the correct defaults. During beta, testers
    # override this same variable with the separately verified beta digest.
    stable = version.split("-beta.", 1)[0]
    expected = "${NUDOCS_HUB_IMAGE:-ghcr.io/nutrient-io/nudocs-hub-oss:" + stable + "}"
    for filename in ("docker-compose.local.yml", "docker-compose.selfhost.yml"):
        # Ask Compose for the service model without interpolation. A runner's
        # .env or an exported image must never hide stale or missing defaults.
        output = subprocess.check_output(
            ["docker", "compose", "--env-file", os.devnull, "-f", filename,
             "config", "--no-interpolate", "--format", "json"],
            cwd=src, env={"PATH": os.environ["PATH"]}, timeout=30,
        )
        hub = json.loads(output).get("services", {}).get("hub", {})
        if hub.get("image") != expected or "build" in hub:
            raise SystemExit(f"{filename}: expected hub.image {expected} without a build override")
