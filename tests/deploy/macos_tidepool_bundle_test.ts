import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import {
  registerMacOsApp,
  unregisterMacOsApp,
} from "../../src/cli/daemon/app_registration.ts";

// Exercise only the macOS bundle functions from the standalone, piped installers.
async function shellBundle(home: string, install: boolean): Promise<void> {
  const source = await Deno.readTextFile(
    install ? "scripts/install.sh" : "scripts/uninstall.sh",
  );
  const start = source.indexOf("owned_macos_tidepool_app() {");
  const end = source.indexOf(
    install ? "install_tauri_binary() {" : 'if [ "$(uname -s)" = "Darwin" ]',
    start,
  );
  assert(start >= 0 && end > start);
  const name = install
    ? "install_macos_tidepool_app"
    : "remove_macos_tidepool_app";
  const result = await new Deno.Command("bash", {
    args: ["-ec", source.slice(start, end) + "\n" + name],
    env: { HOME: home, INSTALL_DIR: join(home, ".local/bin") },
    stderr: "piped",
    stdout: "piped",
  }).output();
  assert(result.success, new TextDecoder().decode(result.stderr));
}

for (const shellInstaller of [true, false]) {
  Deno.test({
    name: `macOS Tidepool bundle preserves ownership across ${
      shellInstaller ? "shell-to-CLI" : "CLI-to-shell"
    } installs`,
    ignore: Deno.build.os === "windows",
    async fn() {
      const home = await Deno.makeTempDir();
      const app = join(home, "Applications/Triggerfish Tidepool.app");
      const contents = join(app, "Contents");
      const plist = join(contents, "Info.plist");
      const link = join(contents, "MacOS/triggerfish-tidepool");
      const binary = join(home, ".local/bin/triggerfish-tidepool");
      const install = () =>
        shellInstaller
          ? shellBundle(home, true)
          : registerMacOsApp(binary, home);
      const uninstall = () =>
        shellInstaller ? unregisterMacOsApp(home) : shellBundle(home, false);

      try {
        await install();
        assertEquals(await Deno.readLink(link), binary);
        const originalPlist = await Deno.readTextFile(plist);
        // Legacy installs point to either supported binary location.
        await Deno.remove(link);
        await Deno.symlink("/usr/local/bin/triggerfish-tidepool", link);
        await install();
        assertEquals(await Deno.readLink(link), binary);

        // A modified plist or a foreign target invalidates ownership.
        await Deno.writeTextFile(plist, "user plist");
        await install();
        await uninstall();
        assertEquals(await Deno.readTextFile(plist), "user plist");
        assertEquals(await Deno.readLink(link), binary);
        await Deno.writeTextFile(plist, originalPlist);
        const otherBinary = join(home, "other");
        await Deno.remove(link);
        await Deno.symlink(otherBinary, link);
        await install();
        await uninstall();
        assertEquals(await Deno.readLink(link), otherBinary);

        // Link a directory to a valid layout outside the bundle.
        await Deno.remove(link);
        await Deno.symlink(binary, link);
        const external = join(home, "external");
        await Deno.rename(contents, external);
        await Deno.symlink(external, contents);
        await install();
        await uninstall();
        assertEquals(await Deno.readTextFile(plist), originalPlist);
        assertEquals(await Deno.readLink(link), binary);
        await Deno.remove(contents);
        await Deno.rename(external, contents);

        // Preserve extra contents while removing owned launcher files.
        const extra = join(contents, "MacOS/user-file");
        await Deno.writeTextFile(extra, "keep");
        await uninstall();
        assertEquals(await Deno.readTextFile(extra), "keep");
        await assertRejects(() => Deno.lstat(plist), Deno.errors.NotFound);
        await assertRejects(() => Deno.lstat(link), Deno.errors.NotFound);
        await Deno.remove(app, { recursive: true });
        await install();
        await uninstall();
        await assertRejects(() => Deno.lstat(app), Deno.errors.NotFound);
      } finally {
        await Deno.remove(home, { recursive: true });
      }
    },
  });
}
