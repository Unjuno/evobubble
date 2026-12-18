"""Deployment entry-point and capability boundaries for the active Sites MVP."""
from pathlib import Path
import shutil
import subprocess
import sys
import runpy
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

    def test_active_assembler_needs_no_frozen_legacy_source(self):
        with tempfile.TemporaryDirectory() as fresh:
            directory = Path(fresh)
            source = directory / "sites-mvp"
            shutil.copytree(ROOT / "sites-mvp", source, ignore=shutil.ignore_patterns("__pycache__"))
            output = directory / "mvp"
            result = subprocess.run(
                [sys.executable, "-B", str(source / "build.py"),
                 "--worker-only", "--output-dir", str(output)],
                text=True, capture_output=True, check=False,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('"scope": "worker-only"', result.stdout)
            self.assertTrue((output / "dist/server/index.js").is_file())


    def test_legacy_import_rejects_assembly_and_writing(self):
        legacy = runpy.run_path(str(ROOT / "scripts/build-sites.py"))
        with tempfile.TemporaryDirectory() as fresh:
            missing = Path(fresh) / "absent"
            for function, args in (("assemble", (missing, missing)), ("write_bundle", (missing, {}))):
                with self.subTest(function=function):
                    with self.assertRaisesRegex(ValueError, "Legacy Sites packaging is frozen"):
                        legacy[function](*args)
            self.assertFalse(missing.exists())


if __name__ == "__main__":
    unittest.main()
