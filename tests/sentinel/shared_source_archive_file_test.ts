import { assertEquals, assertRejects } from "@std/assert";
import { dirname, join } from "@std/path";
import { loadSentinelGraph } from "../../src/sentinel/graph.ts";
import { publishSentinelInput } from "../../src/sentinel/published_input.ts";
import {
  digestSentinelSnapshot,
  readSharedSentinelFindingSource,
  sentinelSourceSnapshotPath,
} from "../../src/sentinel/shared_inventory.ts";
import { resolveSentinelCasePath } from "../../src/sentinel/cases.ts";

Deno.test({
  name:
    "An exact shared finding rejects a linked archive file or parent even with matching bytes",
  ignore: Deno.build.os === "windows",
  async fn() {
    const base = await Deno.makeTempDir();
    try {
      const snapshot = loadSentinelGraph({
        version: 1,
        nodes: [
          { id: "asset", kind: "asset", label: "Shared asset" },
          {
            id: "finding",
            kind: "finding",
            label: "Reported finding",
            severity: "high",
          },
        ],
        edges: [{ from: "finding", to: "asset", relation: "affects" }],
      }).snapshot();
      const reference = {
        caseId: "peer",
        snapshotDigest: digestSentinelSnapshot(snapshot),
        assetId: "asset",
        findingId: "finding",
      };
      const archive = sentinelSourceSnapshotPath(
        base,
        reference.caseId,
        reference.snapshotDigest,
      );
      const current = resolveSentinelCasePath(base, reference.caseId);
      const external = join(base, "same-content.json");
      await publishSentinelInput(current, snapshot);
      await publishSentinelInput(external, snapshot);
      await Deno.mkdir(dirname(archive), { recursive: true, mode: 0o700 });
      await Deno.symlink(external, archive);
      await assertRejects(
        () => readSharedSentinelFindingSource(base, reference),
        Error,
        "operator-controlled regular file",
      );

      await Deno.remove(archive);
      await publishSentinelInput(archive, snapshot);
      assertEquals(
        (await readSharedSentinelFindingSource(base, reference)).status,
        "available",
      );

      const relocated = join(base, "relocated-peer");
      await Deno.rename(dirname(archive), relocated);
      await Deno.symlink(relocated, dirname(archive));
      await assertRejects(
        () => readSharedSentinelFindingSource(base, reference),
        Error,
        "operator-controlled directory",
      );
    } finally {
      await Deno.remove(base, { recursive: true });
    }
  },
});

Deno.test("missing archive directories and unsafe existing directories give distinct results", async () => {
  const {operatorSourceDirectoryExists} = await import("../../src/sentinel/source_snapshot_lock.ts");
  const {assertEquals,assertRejects} = await import("@std/assert");
  const dir = await Deno.makeTempDir();
  try {
    const name = dir+"/archive";
    assertEquals(await operatorSourceDirectoryExists(name), false);
    await Deno.writeTextFile(name, "fixture");
    await assertRejects(()=>operatorSourceDirectoryExists(name),Error,"operator-controlled directory");
    if (Deno.build.os !== "windows") {
      await Deno.remove(name);
      await Deno.mkdir(name);
      await Deno.chmod(name,0o777);
      await assertRejects(()=>operatorSourceDirectoryExists(name),Error,"operator-controlled directory");
    }
  } finally {await Deno.remove(dir,{recursive:true});}
});

Deno.test({
  name: "Windows source permission checks immediately observe changed DACLs",
  ignore: Deno.build.os !== "windows",
  async fn() {
    const {assertEquals,assertRejects} = await import("@std/assert");
    const {operatorSourceDirectoryExists} = await import("../../src/sentinel/source_snapshot_lock.ts");
    const dir = await Deno.makeTempDir();
    const apply = async (allowOthers: boolean) => {
      const shell = join(Deno.env.get("SystemRoot") ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      const result = await new Deno.Command(shell, {args: ["-NoProfile", "-NonInteractive", "-Command", `
        $ErrorActionPreference = 'Stop'
        $acl = New-Object Security.AccessControl.DirectorySecurity
        $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
        $acl.SetOwner($sid)
        $acl.SetAccessRuleProtection($true, $false)
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow'))
        if ($env:TF_TEST_GRANT -eq '1') {
          $everyone = [Security.Principal.SecurityIdentifier]::new('S-1-1-0')
          $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($everyone, 'Write', 'Allow'))
        }
        [IO.Directory]::SetAccessControl($env:TF_TEST_SOURCE_DIR, $acl)
      `],env:{TF_TEST_SOURCE_DIR:dir,TF_TEST_GRANT:allowOthers?"1":"0"}}).output();
      assertEquals(result.success,true);
    };
    try {
      await apply(false);
      assertEquals(await operatorSourceDirectoryExists(dir),true);
      await apply(true);
      await assertRejects(()=>operatorSourceDirectoryExists(dir),Error,"operator-controlled");
      await apply(false);
      assertEquals(await operatorSourceDirectoryExists(dir),true);
    } finally {await Deno.remove(dir,{recursive:true});}
  },
});
