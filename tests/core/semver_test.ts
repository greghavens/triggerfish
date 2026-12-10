/**
 * Latest-version catalog lookup tests.
 *
 * Covers the shared core helper `findLatestVersionedEntry` and the two
 * public wrappers built on it: `findLatestEntry` (plugin Reef) and
 * `findLatestSkillEntry` (skill Reef registry).
 */
import { assertEquals, assertStrictEquals } from "@std/assert";
import { findLatestVersionedEntry } from "../../src/core/semver.ts";
import { findLatestEntry } from "../../src/plugin/reef_catalog.ts";
import type { ReefPluginCatalogEntry } from "../../src/plugin/reef_catalog.ts";
import { findLatestSkillEntry } from "../../src/tools/skills/registry_catalog.ts";
import type { ReefCatalogEntry } from "../../src/tools/skills/registry_types.ts";

interface NamedVersion {
  readonly name: string;
  readonly version: string;
}

type LatestEntryFinder = (
  entries: readonly NamedVersion[],
  name: string,
) => NamedVersion | null;

function pluginEntry(name: string, version: string): ReefPluginCatalogEntry {
  return {
    name,
    version,
    description: "",
    author: "",
    classification: "PUBLIC",
    trust: "trusted",
    tags: [],
    checksum: "",
    publishedAt: "",
    declaredEndpoints: [],
  };
}

function skillEntry(name: string, version: string): ReefCatalogEntry {
  return {
    name,
    version,
    description: "",
    author: "",
    tags: [],
    category: "",
    classificationCeiling: "PUBLIC",
    checksum: "",
    publishedAt: "",
  };
}

const findViaPluginReef: LatestEntryFinder = (entries, name) =>
  findLatestEntry({
    entries: entries.map((e) => e as ReefPluginCatalogEntry),
    generatedAt: "",
  }, name);

const findViaSkillRegistry: LatestEntryFinder = (entries, name) =>
  findLatestSkillEntry({
    entries: entries.map((e) => e as ReefCatalogEntry),
    generatedAt: "",
  }, name);

const SUBJECTS: ReadonlyArray<{
  readonly label: string;
  readonly find: LatestEntryFinder;
  readonly make: (name: string, version: string) => NamedVersion;
}> = [
  { label: "findLatestEntry", find: findViaPluginReef, make: pluginEntry },
  {
    label: "findLatestSkillEntry",
    find: findViaSkillRegistry,
    make: skillEntry,
  },
];

for (const { label, find, make } of SUBJECTS) {
  Deno.test(`${label}: returns null for an empty catalog`, () => {
    assertEquals(find([], "foo"), null);
  });

  Deno.test(`${label}: returns null when no entry matches`, () => {
    assertEquals(find([make("bar", "1.0.0")], "foo"), null);
  });

  Deno.test(`${label}: matches names case-insensitively`, () => {
    const entry = make("My-Plugin", "1.0.0");
    assertStrictEquals(find([entry], "my-plugin"), entry);
    assertStrictEquals(find([entry], "MY-PLUGIN"), entry);
  });

  Deno.test(`${label}: highest version wins regardless of order`, () => {
    const low = make("foo", "1.2.0");
    const high = make("foo", "1.10.0");
    const mid = make("FOO", "1.9.9");
    assertStrictEquals(find([low, high, mid], "foo"), high);
    assertStrictEquals(find([mid, low, high], "foo"), high);
  });

  Deno.test(`${label}: earliest entry wins on version ties`, () => {
    const first = make("foo", "1.0.0");
    const tiedCase = make("FOO", "1.0.0");
    const tiedPre = make("Foo", "1.0.0-beta");
    assertStrictEquals(find([first, tiedCase, tiedPre], "foo"), first);
    assertStrictEquals(find([tiedPre, first, tiedCase], "foo"), tiedPre);
  });

  Deno.test(`${label}: ignores entries with other names`, () => {
    const other = make("bar", "9.0.0");
    const target = make("foo", "0.1.0");
    assertStrictEquals(find([other, target], "foo"), target);
  });

  Deno.test(`${label}: returns the catalog's own entry object`, () => {
    const entry = make("foo", "2.0.0");
    const result = find([make("foo", "1.0.0"), entry], "foo");
    assertStrictEquals(result, entry);
  });
}

// ─── Core helper ─────────────────────────────────────────────────────────────

Deno.test("findLatestVersionedEntry: returns null for empty entries", () => {
  assertEquals(findLatestVersionedEntry([], "foo"), null);
});

Deno.test("findLatestVersionedEntry: returns null when no entry matches", () => {
  const entries = [{ name: "bar", version: "1.0.0" }];
  assertEquals(findLatestVersionedEntry(entries, "foo"), null);
});

Deno.test("findLatestVersionedEntry: matches names case-insensitively", () => {
  const entry = { name: "Foo", version: "1.0.0" };
  assertStrictEquals(findLatestVersionedEntry([entry], "fOO"), entry);
});

Deno.test("findLatestVersionedEntry: highest version wins", () => {
  const high = { name: "foo", version: "2.0.0" };
  const entries = [{ name: "foo", version: "1.9.9" }, high, {
    name: "foo",
    version: "1.10.0",
  }];
  assertStrictEquals(findLatestVersionedEntry(entries, "foo"), high);
});

Deno.test("findLatestVersionedEntry: compares version parts numerically", () => {
  const minor10 = { name: "foo", version: "1.10.0" };
  const minor9 = { name: "foo", version: "1.9.0" };
  assertStrictEquals(
    findLatestVersionedEntry([minor9, minor10], "foo"),
    minor10,
  );
  assertStrictEquals(
    findLatestVersionedEntry([minor10, minor9], "foo"),
    minor10,
  );
  const patch10 = { name: "foo", version: "1.2.10" };
  const patch9 = { name: "foo", version: "1.2.9" };
  assertStrictEquals(
    findLatestVersionedEntry([patch9, patch10], "foo"),
    patch10,
  );
  assertStrictEquals(
    findLatestVersionedEntry([patch10, patch9], "foo"),
    patch10,
  );
});

Deno.test("findLatestVersionedEntry: earliest entry wins on ties", () => {
  const first = { name: "foo", version: "1.0" };
  const entries = [first, { name: "FOO", version: "1.0.0" }, {
    name: "foo",
    version: "1.0.0-rc.1",
  }];
  assertStrictEquals(findLatestVersionedEntry(entries, "foo"), first);
});

Deno.test("findLatestVersionedEntry: preserves extra entry fields", () => {
  const entry = { name: "foo", version: "1.0.0", checksum: "abc" };
  const result = findLatestVersionedEntry([entry], "foo");
  assertStrictEquals(result, entry);
  assertEquals(result?.checksum, "abc");
});
