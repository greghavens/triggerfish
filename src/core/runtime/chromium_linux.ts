import { dirname, join } from "@std/path";
import { createLogger } from "../logger/mod.ts";

const log = createLogger("chromium-runtime");

const SYSTEM_BROWSER_DIR = "/usr/lib/triggerfish/chromium";
const APPARMOR_USERNS =
  "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";

interface ChromiumArchive {
  readonly runtimeKey: string;
  readonly archive: URL;
  readonly executable: string;
}

interface UbuntuChromiumArchive extends ChromiumArchive {
  readonly version: string;
}

/** Determine whether the bundled browser needs Ubuntu's system package. */
export async function needsUbuntuBrowserPackage(): Promise<boolean> {
  if (Deno.build.os !== "linux") return false;
  try {
    const release = await Deno.readTextFile("/etc/os-release");
    if (
      !/^ID="?ubuntu"?$/m.test(release) ||
      !/^VERSION_ID="?24\.04"?$/m.test(release)
    ) {
      return false;
    }
    // ARM64 also needs the system-provided libraries of the Noble build.
    return Deno.build.arch === "aarch64" ||
      (await Deno.readTextFile(
          "/proc/sys/kernel/apparmor_restrict_unprivileged_userns",
        )).trim() === "1";
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

export async function installedSystemChromium(
  source: ChromiumArchive,
): Promise<string | undefined> {
  if (Deno.build.os !== "linux") return undefined;
  const executable = join(
    SYSTEM_BROWSER_DIR,
    source.runtimeKey,
    source.executable,
  );
  try {
    if (!(await Deno.lstat(executable)).isFile) return undefined;
    for (let path = executable; path !== "/"; path = dirname(path)) {
      const stat = await Deno.lstat(path);
      if (stat.uid !== 0 || stat.mode === null || (stat.mode & 0o022) !== 0) {
        log.warn("Bundled Chromium path has unsafe ownership or mode", {
          operation: "installedSystemChromium",
          path,
          uid: stat.uid,
          mode: stat.mode,
        });
        return undefined;
      }
    }
    return executable;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
}

// The helper is passed as a fixed script, and reads the gateway's embedded
// archive on stdin. Only the root-owned copy is hashed, extracted and passed
// to apt. No user-writable archive is opened by dpkg or run as a package.
const INSTALL_SCRIPT = `
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
umask 022
stage=$(mktemp -d /var/tmp/triggerfish-chromium-XXXXXX)
trap 'rm -r -- "$stage"' EXIT
trap 'exit 1' HUP INT TERM
archive="$stage/chromium.tar.gz"
cat > "$archive"
printf '%s  %s\n' "$1" "$archive" | sha256sum -c -
install_dir="/usr/lib/triggerfish/chromium/$2"
package="$stage/package"
browser="$package$install_dir"
mkdir -p "$browser" "$package/DEBIAN" "$package/etc/apparmor.d"
depends=$(/usr/bin/python3 -I - "$archive" "$browser" <<'PYTHON'
from pathlib import Path, PurePosixPath
import re
import sys
import tarfile

with tarfile.open(sys.argv[1], "r:gz") as archive:
    for member in archive.getmembers():
        path = PurePosixPath(member.name)
        if path.is_absolute() or ".." in path.parts or not (member.isfile() or member.isdir()):
            raise SystemExit("Unsafe embedded Chromium archive member")
    archive.extractall(sys.argv[2], filter="data")
depends = (Path(sys.argv[2]) / "licenses/chromium-ubuntu-depends").read_text().strip()
if not re.fullmatch(r"[a-zA-Z0-9.+,| :()=~<>-]+", depends):
    raise SystemExit("Invalid embedded Chromium package dependencies")
print(depends)
PYTHON
)
cat > "$package/DEBIAN/control" <<EOF
Package: triggerfish-chromium
Version: $3
Architecture: $5
Maintainer: Triggerfish
Description: Chromium bundled in the Triggerfish gateway
Depends: $depends
EOF
cat > "$package/etc/apparmor.d/triggerfish-chromium" <<EOF
abi <abi/4.0>,
include <tunables/global>
profile triggerfish-chromium $install_dir/$4 flags=(unconfined) {
  userns,
}
EOF
cat > "$package/DEBIAN/postinst" <<'EOF'
#!/bin/sh
set -e
if [ -e /sys/module/apparmor/parameters/enabled ] &&
   [ "$(cat /sys/module/apparmor/parameters/enabled)" = Y ]; then
    /usr/sbin/apparmor_parser -r /etc/apparmor.d/triggerfish-chromium
fi
EOF
chmod 755 "$package/DEBIAN/postinst"
deb="$stage/triggerfish-chromium.deb"
dpkg-deb --root-owner-group -Zgzip -z3 --build "$package" "$deb"
chmod 755 "$stage"
apt-get install -y --reinstall --no-install-recommends "$deb"
`;

/** Install the exact embedded Ubuntu browser and its OS-managed sandbox profile. */
export async function installSystemChromium(
  source: UbuntuChromiumArchive,
): Promise<void> {
  if (
    !await needsUbuntuBrowserPackage() || await installedSystemChromium(source)
  ) return;
  const archive = await Deno.readFile(source.archive);
  const checksum = new Uint8Array(
    await crypto.subtle.digest("SHA-256", archive),
  ).toHex();
  const helper = [
    "/bin/sh",
    "-ec",
    INSTALL_SCRIPT,
    "install-triggerfish-chromium",
    checksum,
    source.runtimeKey,
    source.version,
    source.executable,
    Deno.build.arch === "aarch64" ? "arm64" : "amd64",
  ];
  const command = Deno.uid() === 0
    ? helper
    : ["/usr/bin/sudo", "--", ...helper];
  const installer = new Deno.Command(command[0], {
    args: command.slice(1),
    clearEnv: true,
    env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C.UTF-8" },
    stdin: "piped",
    stdout: "inherit",
    stderr: "inherit",
  }).spawn();
  const transfer = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(archive);
      controller.close();
    },
  }).pipeTo(installer.stdin);
  const [sent, result] = await Promise.allSettled([transfer, installer.status]);
  if (
    sent.status !== "fulfilled" || result.status !== "fulfilled" ||
    !result.value.success || !await installedSystemChromium(source)
  ) {
    throw new Error(
      "Ubuntu did not install the bundled Chromium. Check the package setup output.",
    );
  }
}
