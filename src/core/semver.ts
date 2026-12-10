/**
 * Semver comparison and latest-version catalog lookup.
 *
 * Shared by the skill registry (tools/skills) and the plugin Reef
 * (plugin/), which cannot import each other across Layer 1.
 *
 * @module
 */

/** A catalog entry identified by name and semver version. */
export interface VersionedCatalogEntry {
  readonly name: string;
  readonly version: string;
}

/**
 * Compare two semver version strings.
 *
 * Pre-release suffixes (anything from the first `-`) are ignored and only
 * the first three numeric parts are compared; missing parts count as 0.
 *
 * @returns 1 if a > b, -1 if a < b, 0 if equal
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const stripPre = (v: string) => v.replace(/-.*$/, "");
  const partsA = stripPre(a).split(".").map(Number);
  const partsB = stripPre(b).split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const va = partsA[i] ?? 0;
    const vb = partsB[i] ?? 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

/**
 * Find the highest-versioned entry with the given name (case-insensitive).
 *
 * On version ties the earliest matching entry is kept.
 *
 * @param entries - Catalog entries to search
 * @param name - Entry name to match, compared case-insensitively
 * @returns The latest matching entry, or null if none match
 */
export function findLatestVersionedEntry<T extends VersionedCatalogEntry>(
  entries: readonly T[],
  name: string,
): T | null {
  const matches = entries.filter(
    (e) => e.name.toLowerCase() === name.toLowerCase(),
  );
  if (matches.length === 0) return null;
  return matches.reduce((latest, entry) =>
    compareSemver(entry.version, latest.version) > 0 ? entry : latest
  );
}
