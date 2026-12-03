import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { createAutoLaunchBrowserExecutor } from "../../../src/tools/browser/executor/tools_executor_autolaunch.ts";
import { createBrowserManager } from "../../../src/tools/browser/manager/manager.ts";
import { createDomainPolicy } from "../../../src/tools/browser/domains.ts";
import { createSqliteStorage } from "../../../src/core/storage/sqlite.ts";
import { createMemoryStorage } from "../../../src/core/storage/memory.ts";
import type { ClassificationLevel } from "../../../src/core/types/classification.ts";

const chromiumPath = Deno.env.get("TRIGGERFISH_TEST_CHROME");
Deno.test({
  name:
    "managed attach, detach, kill and profile erasure stay inside the authorized agent",
  ignore: !chromiumPath || Deno.build.os !== "linux",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const base = await Deno.makeTempDir();
    const other = await Deno.makeTempDir();
    const storage = createSqliteStorage(base + "/session.sqlite");
    const reopenedStorage = createSqliteStorage(base + "/session.sqlite");
    const manager = createBrowserManager({
      storage,
      chromiumPath,
      profileBaseDir: base,
      headless: true,
      launchArgs: ["--no-sandbox"],
      domainPolicy: createDomainPolicy({
        allowList: [],
        denyList: [],
        classifications: {},
      }),
    });
    let level: ClassificationLevel = "INTERNAL";
    const { executor, close } = createAutoLaunchBrowserExecutor({
      manager,
      agentId: "owner",
      getSessionTaint: () => level,
    });
    let owner = true;
    async function call(
      name: string,
      args: Record<string, unknown> = {},
      release = true,
    ) {
      const commits: ((s: string) => Promise<void>)[] = [];
      const reply = await executor(name, args, {
        isDispatchCurrent: () => true,
        isBrowserSessionCurrent: () => owner,
        afterApprovedResponse: (fn) => commits.push(fn),
      });
      assert(reply);
      if (release) { for (const fn of commits) await fn(reply); }
      return reply;
    }
    try {
      assert((await manager.launch("owner", "INTERNAL")).ok);
      assert((await manager.launch("other", "INTERNAL")).ok);
      const { sessions: [{ id: session_id }] } = JSON.parse(
        await call("browser_session_list"),
      );
      await call("browser_detach", {}, false);
      assert(Array.isArray(JSON.parse(await call("browser_tab_list")).tabs));
      assertEquals(await call("browser_detach"), "Done.");
      assertStringIncludes(await call("browser_tab_list"), "Attach");
      assertStringIncludes(
        await call("browser_attach", { session_id: "http://elsewhere" }),
        "Error:",
      );
      level = "PUBLIC";
      assertStringIncludes(
        await call("browser_attach", { session_id }),
        "Error:",
      );
      level = "INTERNAL";
      assertEquals(await call("browser_attach", { session_id }), "Done.");
      assert(Array.isArray(JSON.parse(await call("browser_tab_list")).tabs));
      assertStringIncludes(await call("browser_delete_data"), "Error:");
      owner = false;
      assertStringIncludes(await call("browser_kill_all"), "Error:");
      owner = true;
      await call("browser_kill_all", {}, false);
      assert(manager.isRunning("owner"));
      await call("browser_close");
      const profile = base + "/owner/profile";
      await Deno.writeTextFile(other + "/keep", "private outsider data");
      await Deno.symlink(other, profile + "/outside");
      await call("browser_delete_data", {}, false);
      assert((await Deno.stat(profile)).isDirectory);
      await Deno.symlink(
        Deno.hostname() + "-" + Deno.pid,
        profile + "/SingletonLock",
      );
      await assertRejects(() => call("browser_delete_data"));
      await Deno.remove(profile + "/SingletonLock");
      assertEquals(await call("browser_delete_data"), "Done.");
      await assertRejects(() => Deno.stat(profile), Deno.errors.NotFound);
      assertEquals(
        await Deno.readTextFile(other + "/keep"),
        "private outsider data",
      );
      assertEquals(await manager.getProfileWatermark("owner"), "INTERNAL");
      assert((await manager.launch("owner", "INTERNAL")).ok);
      // Wait for Chromium's own profile marker before deliberately killing
      // this newly created process.
      for (let attempt = 0; attempt < 100; attempt++) {
        if (
          await Deno.stat(profile + "/Local State").then(
            () => true,
            () => false,
          )
        ) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert((await Deno.stat(profile + "/Local State")).isFile);
      assertEquals(await call("browser_kill_all"), "Done.");
      assert(!manager.isRunning("owner"));
      assert(manager.isRunning("other"));
      // A fresh daemon can verify a durable direct-process exit and finish
      // an erase even when the original Chromium left its singleton lock.
      const restarted = createBrowserManager({
        storage: reopenedStorage,
        chromiumPath,
        profileBaseDir: base,
        domainPolicy: manager.domainPolicy,
      });
      const receipt = JSON.parse(
        (await storage.get("browser:profile:owner:process"))!,
      );
      assert(receipt.closed && Number.isSafeInteger(receipt.pid));
      const lock = profile + "/SingletonLock";
      if (!await Deno.lstat(lock).then(() => true, () => false)) {
        await Deno.symlink(Deno.hostname() + "-" + receipt.pid, lock);
      }
      assertEquals(
        await Deno.readLink(lock),
        Deno.hostname() + "-" + receipt.pid,
      );
      await restarted.eraseProfile!("owner", level, () => true);
      await assertRejects(() => Deno.stat(profile), Deno.errors.NotFound);
      assert((await Deno.stat(base + "/other/profile")).isDirectory);
    } finally {
      await close();
      await manager.close("other");
      await reopenedStorage.close();
      await storage.close();
      await Deno.remove(base, { recursive: true });
      await Deno.remove(other, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "interrupted erasure blocks relaunch and reconciles retired and replacement profiles",
  ignore: Deno.build.os !== "linux",
  async fn() {
    const { eraseManagedProfile, profileEraseKey } = await import(
      "../../../src/tools/browser/manager/profile_cleanup.ts"
    );
    const base = await Deno.makeTempDir();
    const agent = "owner";
    const parent = base + "/" + agent;
    const profile = parent + "/profile";
    const storage = createMemoryStorage();
    const key = profileEraseKey(agent);
    const createProfile = async () => {
      await Deno.mkdir(profile, { recursive: true, mode: 0o700 });
      await Deno.writeTextFile(profile + "/Local State", "{}");
    };
    const erase = (authorize = () => Promise.resolve(true)) =>
      eraseManagedProfile(base, agent, () => true, storage, authorize);
    try {
      await createProfile();
      let checks = 0;
      await assertRejects(() => erase(() => Promise.resolve(++checks < 2)));
      const pending = JSON.parse((await storage.get(key))!);
      const parked = parent + "/.retired-" + pending.id;
      assert((await Deno.stat(parked)).isDirectory);
      const manager = createBrowserManager({
        storage,
        profileBaseDir: base,
        domainPolicy: createDomainPolicy({
          allowList: [],
          denyList: [],
          classifications: {},
        }),
      });
      assertEquals((await manager.launch(agent, "PUBLIC")).ok, false);
      await assertRejects(() => Deno.stat(profile), Deno.errors.NotFound);
      await createProfile();
      await erase();
      await assertRejects(() => Deno.stat(parked), Deno.errors.NotFound);
      await assertRejects(() => Deno.stat(profile), Deno.errors.NotFound);
      assertEquals(await storage.get(key), "complete");
      // Simulate a crash after the parked inode was removed, before the
      // intent was acknowledged. Construct a distinct identity deterministically.
      await createProfile();
      const live = await Deno.stat(profile);
      await storage.set(
        key,
        JSON.stringify({
          id: crypto.randomUUID(),
          identity: String(live.dev) + ":" + String(BigInt(live.ino!) + 1n),
        }),
      );
      await erase();
      assertEquals(await storage.get(key), "complete");
      await assertRejects(() => Deno.stat(profile), Deno.errors.NotFound);
    } finally {
      await Deno.remove(base, { recursive: true });
    }
  },
});
