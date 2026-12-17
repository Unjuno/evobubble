"""Deployment entry-point and capability boundaries for the active Sites MVP."""
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]


class SitesPackagingGuardTests(unittest.TestCase):
    def test_legacy_cli_refuses_before_accessing_input_or_creating_output(self):
        with tempfile.TemporaryDirectory() as fresh:
            directory = Path(fresh)
            output = directory / "legacy"
            result = subprocess.run(
                [sys.executable, "-B", str(ROOT / "scripts/build-sites.py"),
                 "--private-site-source", str(directory / "absent"), "--output-dir", str(output)],
                text=True, capture_output=True, check=False,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("Legacy Sites packaging is frozen; use sites-mvp/build.py.", result.stderr)
            self.assertFalse(output.exists())

    def test_active_assembler_keeps_loading_pinned_components_and_shared_helpers(self):
        with tempfile.TemporaryDirectory() as fresh:
            output = Path(fresh) / "mvp"
            result = subprocess.run(
                [sys.executable, "-B", str(ROOT / "sites-mvp/build.py"),
                 "--worker-only", "--output-dir", str(output)],
                text=True, capture_output=True, check=False,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('"scope": "worker-only"', result.stdout)
            self.assertTrue((output / "dist/server/index.js").is_file())


if __name__ == "__main__":
    unittest.main()
