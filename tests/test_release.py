"""Tests for tools/release.py (version bumps and the release files the release workflow publishes).

    python3 -m unittest -v tests/test_release.py
"""
import contextlib
import hashlib
import io
import json
import os
import shutil
import sys
import tempfile
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "tools"))
sys.dont_write_bytecode = True
import release  # noqa: E402

FILES = {"MANIFEST": "extension/manifest.json", "BRIDGE": "native-host/ffclaude_bridge.py",
         "README": "README.md", "CHANGELOG": "CHANGELOG.md"}


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        """A scratch copy of the files release.py edits, so tests never touch the real ones."""
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        for attr, rel in FILES.items():
            dst = os.path.join(self.tmp, rel)
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copyfile(os.path.join(ROOT, rel), dst)
            patcher = mock.patch.object(release, attr, dst)
            patcher.start()
            self.addCleanup(patcher.stop)

    def run_quiet(self, fn, *args):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                fn(*args)
            except SystemExit as e:
                return e.code, out.getvalue() + err.getvalue()
        return 0, out.getvalue()

    def set_changelog(self, text):
        release.write(release.CHANGELOG, text)

    def test_the_repository_agrees_with_itself(self):
        code, out = self.run_quiet(release.check)
        self.assertEqual(code, 0, out)

    def test_bump_sets_every_version_and_dates_the_changelog(self):
        self.set_changelog("# Changelog\n\n## Unreleased\n\n* A fix.\n\n## 0.0.1 (2026-12-07)\n\n* First.\n")
        code, out = self.run_quiet(release.bump, "9.8.7")
        self.assertEqual(code, 0, out)
        self.assertEqual(set(release.versions().values()), {"9.8.7"})
        self.assertEqual(release.changelog_section("9.8.7"), "* A fix.")
        self.assertNotIn("## Unreleased", release.read(release.CHANGELOG))
        code, out = self.run_quiet(release.check, "v9.8.7")
        self.assertEqual(code, 0, out)

    def test_bump_needs_unreleased_notes(self):
        self.set_changelog("# Changelog\n\n## Unreleased\n\n## 0.0.1 (2026-12-07)\n\n* First.\n")
        code, out = self.run_quiet(release.bump, "0.0.2")
        self.assertEqual(code, 1)
        self.assertIn("Unreleased", out)
        self.assertEqual(release.manifest()["version"], json.load(open(os.path.join(ROOT, FILES["MANIFEST"])))["version"])

    def test_check_rejects_a_mismatched_or_malformed_tag(self):
        version = release.manifest()["version"]
        for tag in ("v99.0.0", version, "v%s-rc1" % version, "release-%s" % version):
            code, _out = self.run_quiet(release.check, tag)
            self.assertEqual(code, 1, tag)

    def test_assets_writes_the_xpi_updates_json_and_notes(self):
        self.set_changelog("# Changelog\n\n## Unreleased\n\n* Signed builds.\n")
        self.run_quiet(release.bump, "1.2.3")
        signed = os.path.join(self.tmp, "artifacts")
        os.makedirs(signed)
        payload = b"pretend this is a signed xpi"
        with open(os.path.join(signed, "abc123-1.2.3.xpi"), "wb") as f:
            f.write(payload)
        out_dir = os.path.join(self.tmp, "out")
        code, out = self.run_quiet(release.assets, "v1.2.3", signed, out_dir)
        self.assertEqual(code, 0, out)

        with open(os.path.join(out_dir, "ffclaude-1.2.3.xpi"), "rb") as f:
            self.assertEqual(f.read(), payload)
        updates = json.load(open(os.path.join(out_dir, "updates.json")))
        entry = updates["addons"]["ffclaude@ffclaude.local"]["updates"][0]
        self.assertEqual(entry["version"], "1.2.3")
        self.assertEqual(entry["update_hash"], "sha256:" + hashlib.sha256(payload).hexdigest())
        self.assertTrue(entry["update_link"].endswith("/releases/download/v1.2.3/ffclaude-1.2.3.xpi"), entry)
        notes = release.read(os.path.join(out_dir, "notes.md"))
        self.assertIn("* Signed builds.", notes)
        self.assertIn("ffclaude-1.2.3.xpi", notes)

    def test_update_url_matches_where_the_workflow_publishes(self):
        url = release.manifest()["browser_specific_settings"]["gecko"]["update_url"]
        self.assertEqual(url, "https://github.com/%s/releases/latest/download/updates.json" % release.REPO)


if __name__ == "__main__":
    unittest.main()
