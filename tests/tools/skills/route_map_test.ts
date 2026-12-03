import { assert, assertEquals } from "@std/assert";
import { createWorkspace } from "../../../src/exec/workspace.ts";
import { createExecTools } from "../../../src/exec/tools.ts";
import { createSkillLoader } from "../../../src/tools/skills/loader.ts";
import { createSkillScanner } from "../../../src/tools/skills/scanner.ts";
import { createSkillToolExecutor } from "../../../src/tools/skills/tools.ts";

Deno.test("bundled route-map runs from read_skill and writes the expected route map JSON", async () => {
  const bundledDir =
    new URL("../../../src/skills/bundled", import.meta.url).pathname;
  const loader = createSkillLoader({
    directories: [bundledDir],
    dirTypes: { [bundledDir]: "bundled" },
  });
  const read = createSkillToolExecutor({
    skillLoader: loader,
    skillScanner: createSkillScanner(),
  });
  const result = await read("read_skill", {
    type: "BUNDLED",
    skill_name: "route-map",
  });
  assert(result && !result.startsWith("Error:"), result ?? "");
  const skill = JSON.parse(result);
  assertEquals(skill.found, true);
  const script = /```python\n([\s\S]+?)```/.exec(skill.content)?.[1];
  assert(script);
  assertEquals(
    script,
    await Deno.readTextFile(
      bundledDir + "/route-map/scripts/extract_route_map.py",
    ),
  );
  const base = await Deno.makeTempDir();
  try {
    const workspace = await createWorkspace({
      agentId: "route-test",
      basePath: base,
    });
    const exec = createExecTools(workspace);
    assert((await exec.write("extract_route_map.py", script)).ok);
    assert(
      (await exec.write(
        "chunks/.ignored.js",
        'X:{name:"hidden",link:"/hidden"}',
      )).ok,
    );
    assert(
      (await exec.write(
        "chunks/nested/ignored.js",
        'X:{name:"nested",link:"/nested"}',
      )).ok,
    );
    const command = "python3 extract_route_map.py chunks out";
    const empty = await exec.runCommand(command);
    assert(empty.ok);
    assertEquals(empty.value.exitCode, 1);
    assert((await Deno.stat(workspace.path + "/out")).isDirectory);
    assert(
      (await exec.write(
        "chunks/main.js",
        'A:{name:"old",link:"/old"},B:{name:"日本語",link:"/b"},A:{name:"",link:"/new"}',
      )).ok,
    );
    const found = await exec.runCommand(command);
    assert(found.ok);
    assertEquals(found.value.exitCode, 0);
    assertEquals(
      found.value.stdout,
      "[+] 2 routes from main.js -> out/route_map.json\n",
    );
    assertEquals(
      await Deno.readTextFile(workspace.path + "/out/route_map.json"),
      JSON.stringify(
        { A: { name: "", link: "/new" }, B: { name: "日本語", link: "/b" } },
        null,
        2,
      ),
    );
    // The reference treats the source as a glob, including directory
    // metacharacters. Verify the direct CLI on a source path with brackets.
    assert(
      (await exec.write(
        "variants/i/a.js",
        '123KEY:{name:"digit prefix",link:"/i"}',
      )).ok,
    );
    assert(
      (await exec.write(
        "variants/[id]/a.js",
        'LITERAL:{name:"literal",link:"/literal"}',
      )).ok,
    );
    const packaged = await new Deno.Command("python3", {
      cwd: workspace.path,
      args: [
        bundledDir + "/route-map/scripts/extract_route_map.py",
        "variants/[id]",
        "out",
      ],
    }).output();
    assertEquals(packaged.code, 0);
    assertEquals(
      JSON.parse(
        await Deno.readTextFile(workspace.path + "/out/route_map.json"),
      ),
      { KEY: { name: "digit prefix", link: "/i" } },
    );
  } finally {
    await Deno.remove(base, { recursive: true });
  }
});
