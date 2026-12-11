"""Offline release-policy tests. GitHub, the container registry and Docker are mocked."""
import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
import sys
import unittest
from unittest.mock import call, patch
from urllib.error import HTTPError

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import release_all_in_one as release


REVISION = "a" * 40
DIGESTS = {"arm64": "sha256:" + "2" * 64, "amd64": "sha256:" + "1" * 64}
INDEX_DIGEST = "sha256:" + "b" * 64
INDEX = (INDEX_DIGEST, {"manifests": [
    {"platform": {"os": "linux", "architecture": arch}, "digest": digest} for arch, digest in DIGESTS.items()
]})


class AllInOneRelease(unittest.TestCase):
    def test_main_revision_is_checked_against_git(self):
        context = {"GITHUB_REPOSITORY": "Helicone/helicone", "GITHUB_REF": "refs/heads/main", "GITHUB_SHA": REVISION}
        with patch.dict(os.environ, context), patch.object(release.subprocess, "check_output") as refs:
            refs.return_value = f"{REVISION}\trefs/heads/main\n"
            release.check_main(REVISION)
            refs.return_value = f"{'b' * 40}\trefs/heads/main\n"
            with self.assertRaises(ValueError):
                release.check_main(REVISION)
            with patch.dict(os.environ, {"GITHUB_REF": "refs/heads/other"}), self.assertRaises(ValueError):
                release.check_main(REVISION)

    @patch.object(release, "pull_token", return_value="test")
    def test_publish_and_retry(self, _token):
        for existing in [None, INDEX]:
            with self.subTest(existing=existing is not None), patch.object(release, "check_main") as current, \
                    patch.object(release, "manifest", side_effect=([None, INDEX, INDEX] if existing is None else [INDEX, INDEX])), \
                    patch.object(release, "tag") as tag:
                self.assertEqual(release.promote(REVISION, DIGESTS), INDEX_DIGEST)
                expected = [] if existing else [call(f"sha-{REVISION}", [DIGESTS["amd64"], DIGESTS["arm64"]])]
                self.assertEqual(tag.call_args_list, expected + [call("latest", [INDEX_DIGEST])])
                self.assertEqual(current.call_count, 2)

    @patch.object(release, "pull_token", return_value="test")
    def test_existing_tag_mismatch_and_stale_main_stop_promotion(self, _token):
        with patch.object(release, "manifest", return_value=INDEX), patch.object(release, "tag") as tag:
            with patch.object(release, "check_main"), self.assertRaises(ValueError):
                release.promote(REVISION, {**DIGESTS, "arm64": "sha256:" + "9" * 64})
            with patch.object(release, "check_main", side_effect=[None, ValueError("moved")]), self.assertRaises(ValueError):
                release.promote(REVISION, DIGESTS)
            tag.assert_not_called()

    def test_missing_or_extra_architectures_are_rejected(self):
        entries = INDEX[1]["manifests"]
        for invalid in (entries[:1], entries + entries[:1], [entries[0], entries[0]]):
            with self.assertRaises(ValueError):
                release.platforms((INDEX_DIGEST, {"manifests": invalid}))

    def test_distinguish_absent_tag_from_registry_error(self):
        for status, code, absent in ((404, "MANIFEST_UNKNOWN", True), (404, "NAME_UNKNOWN", False), (403, "DENIED", False)):
            error = HTTPError("https://example.test", status, "registry", {}, BytesIO(json.dumps({"errors": [{"code": code}]}).encode()))
            with patch.object(release, "urlopen", side_effect=error):
                if absent:
                    self.assertIsNone(release.manifest("sha-" + REVISION, "test"))
                else:
                    with self.assertRaises(HTTPError):
                        release.manifest("sha-" + REVISION, "test")

    def test_received_manifest_bytes_match_reported_digest(self):
        data = b'{"manifests":[]}'
        digest = "sha256:" + hashlib.sha256(data).hexdigest()
        for reported in [digest, INDEX_DIGEST]:
            response = BytesIO(data)
            response.headers = {"Docker-Content-Digest": reported}
            with patch.object(release, "urlopen", return_value=response):
                if reported == digest:
                    self.assertEqual(release.manifest("latest", "test")[0], digest)
                else:
                    with self.assertRaises(ValueError):
                        release.manifest("latest", "test")


if __name__ == "__main__":
    unittest.main()
