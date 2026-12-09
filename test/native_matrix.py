"""Run the MyBuddies smoke suite against a pinned, native OpenCode executable."""

import argparse
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import tarfile
from tempfile import TemporaryDirectory


SCENARIOS = ("normal", "busy", "recover", "tail", "long", "refresh", "parked", "controls", "start-recover", "votes")
RELEASES = ("2.4.3", "2.1.4", "1.19.6")


def download(release, directory):
    target = {"linux": "linux", "darwin": "darwin", "win32": "windows"}[sys.platform]
    arch = {"x86_64": "x64", "amd64": "x64", "arm64": "arm64", "aarch64": "arm64"}[platform.machine().lower()]
    prefix = "opencode-" if release.startswith("1.") else "@opencode/cli-"
    package = f"{prefix}{target}-{arch}@{release}"
    npm = shutil.which("npm.cmd" if os.name == "nt" else "npm")
    if npm is None:
        raise RuntimeError("npm is required without --binary")
    output = subprocess.check_output([npm, "pack", "--json", package], cwd=directory, encoding="utf-8", timeout=180)
    record, = json.loads(output)
    binary = directory / ("opencode.exe" if os.name == "nt" else "opencode")
    with tarfile.open(directory / record["filename"], "r:gz") as archive:
        with archive.extractfile(f"package/bin/{binary.name}") as source, binary.open("wb") as output:
            shutil.copyfileobj(source, output)
    binary.chmod(0o755)
    return binary


def verify(release, binary):
    version_output = subprocess.check_output([str(binary), "--version"], encoding="utf-8", timeout=30).strip()
    versions = re.findall(r"(?<![.\d])v?(\d+\.\d+\.\d+)(?![.\d-])", version_output)
    if versions != [release]:
        raise RuntimeError(f"Expected OpenCode {release}, got {version_output}")
    v1 = release.startswith("1.")
    harness = Path(__file__).with_name("native_smoke.py")
    commands = [("normal", ["--version", "1"])] if v1 else [
        (scenario, [] if scenario == "normal" else [f"--{scenario}"]) for scenario in SCENARIOS
    ]
    for scenario, options in commands:
        print(f"{platform.system()} {platform.machine()} · OpenCode {release} · {scenario}", flush=True)
        # OpenCode 1 gets room for a boot retry: its first boot occasionally
        # never answers HTTP on fresh runners, so the harness may restart it.
        # The busy scenario needs the whole 3-minute takeover window.
        subprocess.run([sys.executable, str(harness), str(binary), *options],
                       check=True, timeout=480 if v1 else 480)
    print(f"{len(commands)}/{len(commands)} scenarios passed on OpenCode {release}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("release", choices=RELEASES)
    parser.add_argument("--binary", type=Path, help="Use an existing native binary of the specified release")
    args = parser.parse_args()
    with TemporaryDirectory(prefix="mybuddies-opencode-") as work:
        binary = args.binary.resolve() if args.binary else download(args.release, Path(work))
        verify(args.release, binary)


if __name__ == "__main__":
    main()
