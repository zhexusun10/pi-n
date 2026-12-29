"""Prepare the historical pytest #13253 fixture and a clean test environment."""
import argparse
import hashlib
from io import BytesIO
from pathlib import Path, PurePosixPath
import subprocess
import sys
import tarfile
from urllib.request import urlopen
import venv

HERE = Path(__file__).resolve().parent
# First parent of the squash commit, followed by the merged change.
REVISIONS = (
    ("before.tgz", "task-base", "ca351458d85d0276ee4aa3079c8305feafe42b76",
     "f8004839f86083d9b3628ddcd476efc0db4737d787c2899de8c4d34a34b667d1"),
    ("after.tgz", "acceptance", "5bd393cf0151d5278ad18b508ce06b15bc95a499",
     "aeaa84a0379755d981261de0874d7b3376ea494239d4bd66a667e3126c231210"),
)
# The release build normally generates this ignored module with setuptools-scm.
VERSION = 'version = __version__ = "8.4.0.dev0"\nversion_tuple = __version_tuple__ = (8,4,0,"dev0")\n'


def read_archive(directory, filename, sha, expected):
    if directory is not None:
        data = (directory / filename).read_bytes()
    else:
        with urlopen(f"https://codeload.github.com/pytest-dev/pytest/tar.gz/{sha}", timeout=90) as response:
            data = response.read()
    digest = hashlib.sha256(data).hexdigest()
    if digest != expected:
        raise ValueError(f"{filename} SHA-256 mismatch: {digest}")
    return data


def extract(data, sha, root):
    root.mkdir()
    with tarfile.open(fileobj=BytesIO(data), mode="r:gz") as archive:
        for member in archive:
            name = PurePosixPath(member.name)
            if name.is_absolute() or ".." in name.parts or name.parts[0] != f"pytest-{sha}":
                raise ValueError(f"Unexpected archive path: {member.name}")
            path = root.joinpath(*name.parts[1:])
            if member.isdir():
                path.mkdir(parents=True, exist_ok=True)
            elif member.isfile():
                path.parent.mkdir(parents=True, exist_ok=True)
                with archive.extractfile(member) as source, path.open("xb") as target:
                    target.write(source.read())
                path.chmod(0o755 if member.mode & 0o111 else 0o644)
            else:
                raise ValueError(f"Unexpected archive member: {member.name}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path)
    parser.add_argument("--archives", type=Path, help="Read before.tgz and after.tgz from this directory")
    parser.add_argument("--wheels", type=Path, help="Install locked packages from local wheels, without an index")
    args = parser.parse_args()
    root = args.destination.resolve()
    root.mkdir(parents=True, exist_ok=True)
    for name in ("task-base", "acceptance", "env-build"):
        if (root / name).exists() or (root / name).is_symlink():
            parser.error(f"Use a fresh destination. {root / name} already exists.")
    archives = [(read_archive(args.archives, f, sha, expected), sha, root / name)
                for f, name, sha, expected in REVISIONS]
    for data, sha, target in archives:
        extract(data, sha, target)
    (root / "task-base/src/_pytest/_version.py").write_text(VERSION, encoding="utf-8")
    virtual = root / "env-build"
    venv.EnvBuilder(with_pip=True).create(virtual)
    interpreter = virtual / "bin/python"
    local = ["--no-index", "--find-links", str(args.wheels.resolve())] if args.wheels else []
    subprocess.run([str(interpreter), "-m", "pip", "--disable-pip-version-check", "install",
                    "--only-binary=:all:", *local, "-r", str(HERE / "requirements.txt")], check=True)
    print(f"Prepared {root} with Python {sys.version.split()[0]}")


if __name__ == "__main__":
    main()
