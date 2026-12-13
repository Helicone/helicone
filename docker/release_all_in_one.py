"""Verify the public main revision and promote smoke-tested Docker Hub manifests."""
import hashlib
import json
import os
import re
import subprocess
import sys
from urllib.error import HTTPError
from urllib.request import Request, urlopen


REPOSITORY = "Helicone/helicone"
IMAGE = "helicone/helicone-all-in-one"
ACCEPT = ", ".join((
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
))


def check_main(revision):
    """Require the requested full SHA to be the dispatched and current public main."""
    if (not re.fullmatch(r"[0-9a-f]{40}", revision) or os.getenv("GITHUB_SHA") != revision
            or os.getenv("GITHUB_REF") != "refs/heads/main" or os.getenv("GITHUB_REPOSITORY") != REPOSITORY):
        raise ValueError("Select public main and enter its full commit SHA.")
    remote = subprocess.check_output(
        ["git", "ls-remote", "--exit-code", f"https://github.com/{REPOSITORY}.git", "refs/heads/main"], text=True
    )
    if remote.split() != [revision, "refs/heads/main"]:
        raise ValueError("Public main moved. Dispatch the current revision.")


def pull_token():
    """Get an anonymous pull token for reading the public image manifest."""
    url = f"https://auth.docker.io/token?service=registry.docker.io&scope=repository:{IMAGE}:pull"
    with urlopen(url, timeout=30) as response:
        return json.load(response)["token"]


def manifest(reference, token):
    """Read and hash an exact registry manifest; only an unknown manifest is absent."""
    req = Request(f"https://registry-1.docker.io/v2/{IMAGE}/manifests/{reference}",
                  headers={"Accept": ACCEPT, "Authorization": f"Bearer {token}"})
    try:
        response = urlopen(req, timeout=30)
    except HTTPError as exc:
        with exc:
            if exc.code == 404 and any(error.get("code") == "MANIFEST_UNKNOWN" for error in json.load(exc)["errors"]):
                return None
        raise
    with response:
        data = response.read()
        digest = "sha256:" + hashlib.sha256(data).hexdigest()
        if digest != response.headers.get("Docker-Content-Digest"):
            raise ValueError(f"Registry digest mismatch for {reference}")
    return digest, json.loads(data)


def platforms(info):
    """Read the immutable tag's two native digests, failing closed on a malformed index."""
    if info is None:
        raise ValueError("The immutable tag is missing")
    entries = info[1].get("manifests", [])
    result = {m["platform"]["architecture"]: m["digest"] for m in entries if m["platform"]["os"] == "linux"}
    if (len(entries) != 2 or set(result) != {"amd64", "arm64"} or len(set(result.values())) != 2
            or not all(re.fullmatch(r"sha256:[a-f0-9]{64}", d) for d in result.values())):
        raise ValueError("Expected an immutable index with one Linux image for each architecture")
    return result


def tag(name, digests):
    """Publish a manifest list to a tag of the single approved Docker Hub image."""
    subprocess.run(["docker", "buildx", "imagetools", "create", "--tag", f"{IMAGE}:{name}",
                    *(f"{IMAGE}@{digest}" for digest in digests)], check=True)


def promote(revision, expected):
    """Create the commit tag once, then advance latest to the verified index."""
    check_main(revision)
    if (set(expected) != {"amd64", "arm64"} or len(set(expected.values())) != 2
            or not all(re.fullmatch(r"sha256:[a-f0-9]{64}", value) for value in expected.values())):
        raise ValueError("Expected two distinct smoke-tested platform digests")
    token = pull_token()
    name = f"sha-{revision}"
    info = manifest(name, token)
    if info is None:
        tag(name, [expected["amd64"], expected["arm64"]])
        info = manifest(name, token)
    if platforms(info) != expected:
        raise ValueError("The immutable commit tag differs from the tested platform digests")
    digest = info[0]
    check_main(revision)
    tag("latest", [digest])
    latest = manifest("latest", token)
    if latest is None or latest[0] != digest:
        raise ValueError("The latest tag does not match the checked commit digest")
    return digest


if __name__ == "__main__":
    command, revision = sys.argv[1:3]
    if command == "check-main":
        check_main(revision)
    elif command == "find-platform":
        check_main(revision)
        info = manifest(f"sha-{revision}", pull_token())
        existing = platforms(info)[sys.argv[3]] if info is not None else ""
        print(f"digest={existing}")
    elif command == "promote":
        tested = {arch: os.environ[f"DIGEST_{arch.upper()}"] for arch in ("amd64", "arm64")}
        published = promote(revision, tested)
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as out:
            print(f"Published `{IMAGE}:sha-{revision}` and `latest` at `{published}`.\n", file=out)
            for arch, digest in tested.items():
                print(f"- Linux {arch} `{digest}`", file=out)
    else:
        raise SystemExit("Expected check-main, find-platform or promote")
