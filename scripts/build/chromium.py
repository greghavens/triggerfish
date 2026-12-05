"""Normalize a verified Chromium distribution to the ustar format used inside the gateway."""
import gzip
import os
from pathlib import Path, PurePosixPath
import stat
import subprocess
import sys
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


def main():
    archive, dest = map(Path, sys.argv[1:])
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
                else:
                    add_snap(tar, archive, Path(tmp) / "snap")
        os.replace(staged, dest)


if __name__ == "__main__":
    main()
