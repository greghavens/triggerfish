"""Normalize a verified Chromium distribution to the ustar format used inside the gateway."""
import argparse
import gzip
import io
import os
from pathlib import Path, PurePosixPath
import stat
import subprocess
import tarfile
import tempfile
import zipfile


def add_zip(tar, archive):
    with zipfile.ZipFile(archive) as source:
        for item in source.infolist():
            name = PurePosixPath(item.filename)
            if name.is_absolute() or ".." in name.parts:
                raise ValueError(f"Invalid archive path {name}")
            if item.is_dir() or name.name == "interactive_ui_tests.exe":
                continue
            mode = item.external_attr >> 16
            entry = tarfile.TarInfo(str(name))
            entry.mode = 0o755 if mode & 0o111 else 0o644
            with source.open(item) as content:
                if stat.S_ISLNK(mode):
                    entry.type = tarfile.SYMTYPE
                    entry.linkname = content.read().decode()
                    tar.addfile(entry)
                else:
                    entry.size = item.file_size
                    tar.addfile(entry, content)


def add_snap(tar, archive, root):
    # Canonical builds the executable with an $ORIGIN library path.
    browser = "usr/lib/chromium-browser"
    subprocess.run(["unsquashfs", "-no-progress", "-d", str(root), str(archive),
                    browser, "usr/share/doc", "meta/snap.yaml"], check=True)
    for path in sorted(root.rglob("*")):
        if path.is_dir() or path.name == "chromedriver":
            continue
        relative = path.relative_to(root).as_posix()
        entry = tar.gettarinfo(str(path), arcname=relative)
        entry.uid = entry.gid = entry.mtime = 0
        entry.uname = entry.gname = ""
        entry.mode &= 0o777
        if entry.isfile():
            with path.open("rb") as content:
                tar.addfile(entry, content)
        elif entry.issym() and relative.startswith(browser + "/"):
            tar.addfile(entry)


def add_dependencies(tar, dependencies):
    entry = tarfile.TarInfo("licenses/chromium-ubuntu-depends")
    entry.size = len(dependencies)
    tar.addfile(entry, io.BytesIO(dependencies))


def add_debs(tar, packages, root):
    # Only runtime files and their upstream copyright notices belong in the
    # archive. The distro launcher and package scripts belong to apt installs.
    for package in packages:
        subprocess.run(["dpkg-deb", "-x", str(package), str(root)], check=True)
    versions = [subprocess.check_output(["dpkg-deb", "-f", str(path), "Version"], text=True).strip()
                for path in packages]
    if len(versions) != 2 or versions[0] != versions[1]:
        raise ValueError("Debian Chromium packages must use the same version")
    dependencies = subprocess.check_output(
        ["dpkg-deb", "-f", str(packages[0]), "Depends"], text=True).strip().split(", ")
    dependencies = [name for name in dependencies if not name.startswith("chromium-common ")]
    depends = ", ".join([*dependencies, "apparmor", "fonts-liberation"]).encode()
    add_dependencies(tar, depends)

    browser = root / "usr/lib/chromium"
    notices = [root / "usr/share/doc" / name / "copyright"
               for name in ("chromium", "chromium-common")]
    paths = sorted(browser.rglob("*"))
    for path in paths:
        if path.is_symlink():
            raise ValueError(f"Unexpected Debian Chromium symlink: {path}")
    paths = [path for path in paths if not path.is_dir()]
    for path in [*paths, *notices]:
        if not path.is_file() or path.is_symlink():
            raise ValueError(f"Unexpected Debian Chromium file: {path}")
        name = path.relative_to(root).as_posix()
        entry = tar.gettarinfo(str(path), arcname=name)
        if not entry.isreg():
            raise ValueError(f"Unexpected Debian Chromium hard link: {path}")
        entry.uid = entry.gid = entry.mtime = 0
        entry.uname = entry.gname = ""
        entry.mode = 0o755 if entry.mode & 0o111 else 0o644
        with path.open("rb") as content:
            tar.addfile(entry, content)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("archive", type=Path)
    parser.add_argument("dest", type=Path)
    parser.add_argument("--common", type=Path)
    parser.add_argument("--ubuntu-dependencies")
    args = parser.parse_args()
    archive, dest = args.archive, args.dest
    with tempfile.TemporaryDirectory(dir=dest.parent) as tmp:
        staged = Path(tmp) / "chromium.tar.gz"
        with staged.open("wb") as out, gzip.GzipFile(fileobj=out, filename="", mode="wb", mtime=0, compresslevel=4) as compressed:
            with tarfile.open(fileobj=compressed, mode="w|", format=tarfile.USTAR_FORMAT) as tar:
                license_path = Path(__file__).resolve().parents[2] / "src/core/runtime/CHROMIUM-LICENSE"
                info = tarfile.TarInfo("licenses/CHROMIUM-LICENSE")
                info.size = license_path.stat().st_size
                with license_path.open("rb") as license_file:
                    tar.addfile(info, license_file)
                if zipfile.is_zipfile(archive):
                    add_zip(tar, archive)
                    if args.ubuntu_dependencies:
                        add_dependencies(tar, args.ubuntu_dependencies.encode())
                elif args.common:
                    add_debs(tar, [archive, args.common], Path(tmp) / "debs")
                else:
                    add_snap(tar, archive, Path(tmp) / "snap")
        os.replace(staged, dest)


if __name__ == "__main__":
    main()
