"""Render fixtures with Compose v2. No engine, image pulls or credentials needed."""

import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from channel_compose import verify_compose_defaults


class ComposeDefaults(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.local = self.root / "docker-compose.local.yml"
        self.server = self.root / "docker-compose.selfhost.yml"
        self.image = "${NUDOCS_HUB_IMAGE:-ghcr.io/nutrient-io/nudocs-hub-oss:1.2.3}"
        for path in (self.local, self.server):
            path.write_text("services:\n  hub:\n    image: " + self.image + "\n")

    def test_beta_and_stable_share_the_target_default(self):
        for version in ("1.2.3", "1.2.3-beta.2"):
            verify_compose_defaults(self.root, version)

    def test_a_stale_default_cannot_hide_behind_an_override_or_another_service(self):
        correct = "ghcr.io/nutrient-io/nudocs-hub-oss:1.2.3"
        (self.root / ".env").write_text("NUDOCS_HUB_IMAGE=" + correct + "\n")
        self.server.write_text("services:\n  other:\n    image: " + self.image +
                               "\n  hub:\n    image: " + self.image.replace("1.2.3", "1.2.2") + "\n")
        with patch.dict(os.environ, NUDOCS_HUB_IMAGE=correct):
            with self.assertRaisesRegex(SystemExit, "docker-compose.selfhost.yml"):
                verify_compose_defaults(self.root, "1.2.3-beta.1")

    def test_local_requires_overridable_stable_reference_without_build(self):
        for image in ("ghcr.io/nutrient-io/nudocs-hub-oss:1.2.3",
                      self.image.replace("1.2.3", "1.2.3-beta.1"),
                      self.image + "\n    build: ."):
            self.local.write_text("services:\n  hub:\n    image: " + image + "\n")
            with self.assertRaisesRegex(SystemExit, "docker-compose.local.yml"):
                verify_compose_defaults(self.root, "1.2.3")


if __name__ == "__main__":
    unittest.main()
