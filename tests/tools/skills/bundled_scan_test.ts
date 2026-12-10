/**
 * Bundled skills must pass the skill security scanner.
 *
 * read_skill rejects any skill that fails `scanSkillPackage`, so a bundled
 * SKILL.md that trips the scanner cannot be loaded in production. This test
 * runs the real scanner over every bundled skill so such a regression fails CI.
 */
import { assert } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { createSkillScanner } from "../../../src/tools/skills/scanner.ts";
import { scanSkillPackage } from "../../../src/tools/skills/operations/mod.ts";

const bundledDir = fromFileUrl(
  new URL("../../../src/skills/bundled", import.meta.url),
);

/** List the names of every bundled skill directory containing a SKILL.md. */
function listBundledSkillNames(): readonly string[] {
  const names: string[] = [];
  for (const entry of Deno.readDirSync(bundledDir)) {
    if (!entry.isDirectory) continue;
    try {
      Deno.statSync(join(bundledDir, entry.name, "SKILL.md"));
      names.push(entry.name);
    } catch (err) {
      if (!(err instanceof Deno.errors.NotFound)) throw err;
    }
  }
  return names.sort();
}

Deno.test("Bundled skills: at least one bundled skill is discovered", () => {
  assert(listBundledSkillNames().length > 0);
});

for (const name of listBundledSkillNames()) {
  Deno.test(`Bundled skill passes the security scanner: ${name}`, async () => {
    const markdown = await Deno.readTextFile(
      join(bundledDir, name, "SKILL.md"),
    );
    const result = await scanSkillPackage(createSkillScanner(), markdown);
    assert(
      result.ok,
      `Skill scan failed for ${name}: ${result.warnings.join("; ")}`,
    );
  });
}
