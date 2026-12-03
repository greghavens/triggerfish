import { assertEquals } from "@std/assert";
import { join } from "@std/path";

const directory = new URL(
  "../../../src/skills/bundled/api-recon/scripts/",
  import.meta.url,
).pathname;

async function run(command: string, args: string[]) {
  const result = await new Deno.Command(command, {
    args,
    stdout: "piped",
    stderr: "piped",
  }).output();
  return result;
}

Deno.test("bundled api-recon Python scripts compile", async () => {
  for (
    const name of [
      "harvest_static.py",
      "build_perm_tree.py",
      "spider_mpa.py",
    ]
  ) {
    const result = await run("python3", [
      "-B",
      "-c",
      "import ast,sys;ast.parse(open(sys.argv[1],encoding='utf-8').read())",
      join(directory, name),
    ]);
    assertEquals(
      result.success,
      true,
      new TextDecoder().decode(result.stderr),
    );
  }
});

Deno.test("bundled api-recon JavaScript parses", async () => {
  for (const name of ["preload.js", "runtime_harvest.js"]) {
    const result = await run("node", ["--check", join(directory, name)]);
    assertEquals(
      result.success,
      true,
      new TextDecoder().decode(result.stderr),
    );
  }
});
