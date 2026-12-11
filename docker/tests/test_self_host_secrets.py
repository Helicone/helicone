"""Packaging regression tests. Uses synthetic installation credentials and no Docker daemon."""
import configparser
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]
DOCKER = ROOT / "docker"
SECRETS = DOCKER / "self-host-secrets.sh"
FIELDS = ("S3_ACCESS_KEY", "S3_SECRET_KEY", "BETTER_AUTH_SECRET", "HELICONE_MANUAL_ACCESS_KEY")


class SelfHostSecrets(unittest.TestCase):
    """Verify initialization, fail-closed startup, and configuration of the shipped services."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / "config.env"
        # Keep test results independent of local installation credentials.
        self.env = {"PATH": os.environ["PATH"], "HOME": os.environ["HOME"]}
        self.assertEqual(self.execute(SECRETS, "init", self.path).returncode, 0)
        self.values = dict(line.split("=", 1) for line in self.path.read_text().splitlines())

    def execute(self, *args, extra=None):
        """Capture output in memory so test logs never render a credential or Compose config."""
        return subprocess.run(args, cwd=ROOT, env={**self.env, **(extra or {})},
                              capture_output=True, text=True)

    def test_separate_installs_and_restart(self):
        self.assertEqual(set(self.values), set(FIELDS))
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)
        self.assertNotEqual(self.execute(SECRETS, "init", self.path).returncode, 0)
        self.assertTrue(all(f"{k}={v}" in self.path.read_text().splitlines() for k, v in self.values.items()))
        other = self.path.with_name("other.env")
        self.assertEqual(self.execute(SECRETS, "init", other).returncode, 0)
        other_values = dict(line.split("=", 1) for line in other.read_text().splitlines())
        self.assertTrue(all(self.values[k] != other_values[k] for k in FIELDS))
        for _ in range(2):
            result = self.execute(SECRETS, "run", "sh", "-ec",
                                  '[ "$MINIO_ROOT_USER" = "$S3_ACCESS_KEY" ] && '
                                  '[ "$MINIO_ROOT_PASSWORD" = "$S3_SECRET_KEY" ]', extra=self.values)
            self.assertEqual(result.returncode, 0)

    def test_missing_and_previous_examples_rejected(self):
        invalid = {name: "" for name in FIELDS}
        invalid["S3_SECRET_KEY"] = "minioadmin"
        invalid["BETTER_AUTH_SECRET"] = "MKUcaeqyMD7UBkGeFYY5hwxKS1aB6Vsi"
        invalid["HELICONE_MANUAL_ACCESS_KEY"] = "sk-helicone-rrrrrrr-xxxxxxx-vvvvvvv-wwwwwww"
        marker = self.path.with_name("started")
        for name in FIELDS:
            for value in {"", invalid[name]}:
                with self.subTest(name=name):
                    values = {**self.values, name: value}
                    self.assertNotEqual(self.execute(SECRETS, "validate", extra=values).returncode, 0)
                    self.assertNotEqual(self.execute(SECRETS, "run", "touch", marker, extra=values).returncode, 0)
                    self.assertFalse(marker.exists())

    def test_separate_all_in_one_storage_credentials(self):
        values = {**self.values, "MINIO_ROOT_USER": "isolated-admin"}
        self.assertNotEqual(self.execute(SECRETS, "run", "true", extra=values).returncode, 0)
        values["MINIO_ROOT_PASSWORD"] = self.values["S3_SECRET_KEY"][::-1]
        probe = '[ "$S3_ACCESS_KEY" != "$MINIO_ROOT_USER" ] && [ "$S3_SECRET_KEY" != "$MINIO_ROOT_PASSWORD" ]'
        self.assertEqual(self.execute(SECRETS, "run", "sh", "-ec", probe, extra=values).returncode, 0)
        values["MINIO_ROOT_PASSWORD"] = "minioadmin"
        self.assertNotEqual(self.execute(SECRETS, "run", "true", extra=values).returncode, 0)

    def test_compose_configuration(self):
        args = ["docker", "compose", "-f", DOCKER / "docker-compose.yml", "--env-file", self.path,
                "--profile", "*", "config", "--format", "json"]
        result = self.execute(*args, extra={"S3_ENDPOINT_PUBLIC": "https://storage.example.test"})
        self.assertEqual(result.returncode, 0)
        services = json.loads(result.stdout)["services"]
        for service in ("minio", "minio-setup"):
            env = services[service]["environment"]
            self.assertTrue(env["MINIO_ROOT_USER"] == self.values["S3_ACCESS_KEY"])
            self.assertTrue(env["MINIO_ROOT_PASSWORD"] == self.values["S3_SECRET_KEY"])
        self.assertEqual(services["minio"]["depends_on"]["check-secrets"]["condition"], "service_completed_successfully")
        self.assertEqual(services["minio-setup"]["depends_on"]["minio"]["condition"], "service_healthy")
        for name, service in services.items():
            env = service.get("environment", {})
            if name.startswith(("web", "jawn")):
                self.assertTrue(env["BETTER_AUTH_SECRET"] == self.values["BETTER_AUTH_SECRET"], name)
            if name.startswith(("jawn", "worker-")):
                for key in ("HELICONE_MANUAL_ACCESS_KEY", "S3_ACCESS_KEY", "S3_SECRET_KEY"):
                    self.assertTrue(env[key] == self.values[key], f"{name}: {key}")
                self.assertEqual(service["depends_on"]["minio-setup"]["condition"], "service_completed_successfully")
            if name.startswith("jawn"):
                self.assertEqual(env["S3_ENDPOINT_PUBLIC"], "https://storage.example.test")
                self.assertEqual(env["HELICONE_WORKER_API"], "http://worker-helicone-api:8788")
            for port in service.get("ports", []):
                if name in ("db", "clickhouse", "minio", "mailhog", "redis", "zookeeper", "kafka"):
                    self.assertEqual(port["host_ip"], "127.0.0.1", name)
        self.path.write_text("")
        self.assertNotEqual(self.execute(*args).returncode, 0)

    def test_image_preserves_runtime_secrets(self):
        image = (ROOT / "Dockerfile").read_text()
        self.assertIn('ENTRYPOINT ["/usr/local/bin/helicone-secrets", "run"]', image)
        config = configparser.ConfigParser(interpolation=None)
        config.read(ROOT / "supervisord.conf")
        for key in (*FIELDS, "MINIO_ROOT_USER", "MINIO_ROOT_PASSWORD"):
            self.assertIsNone(re.search(rf"^ENV {key}=", image, re.MULTILINE))
            for section in ("program:minio", "program:minio-setup", "program:jawn", "program:web"):
                self.assertNotIn(f"{key}=", config[section].get("environment", ""))
        self.assertIn("helicone-setup-minio", config["program:minio-setup"]["command"])

    def test_all_in_one_uses_compose_storage_releases(self):
        image = (ROOT / "Dockerfile").read_text()
        compose = (DOCKER / "docker-compose.yml").read_text()
        for tool, stage in (("minio", "minio-server"), ("mc", "minio-client")):
            with self.subTest(tool=tool):
                match = re.search(rf"^FROM (pgsty/{tool}:RELEASE\.[^@ ]+)@sha256:[a-f0-9]{{64}} AS {stage}$",
                                  image, re.MULTILINE)
                self.assertIsNotNone(match)
                self.assertIn(f"image: {match.group(1)}\n", compose)
                self.assertIn(f"COPY --from={stage} /usr/bin/{tool} /usr/local/bin/{tool}", image)
                self.assertIn(f"/usr/local/bin/{tool} --version", image)

    def test_failed_bucket_setup_is_fatal(self):
        mc = self.path.with_name("mc")
        mc.write_text("#!/bin/sh\nexit 17\n")
        mc.chmod(0o700)
        values = {"PATH": f"{mc.parent}:{self.env['PATH']}", "MINIO_ROOT_USER": self.values["S3_ACCESS_KEY"],
                  "MINIO_ROOT_PASSWORD": self.values["S3_SECRET_KEY"]}
        result = self.execute(DOCKER / "setup-minio.sh", "http://unused.example.test", extra=values)
        self.assertEqual(result.returncode, 17)
        self.assertFalse(any(v in result.stdout + result.stderr for v in self.values.values()))


if __name__ == "__main__":
    unittest.main()
