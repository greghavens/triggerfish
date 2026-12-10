/**
 * Describes the packaged reply reviewer distribution for each supported platform.
 *
 * @module
 */

/** Pinned relocatable CPython runtimes for the gateway release matrix. */
const digests: Record<string, string> = {
  "x86_64-unknown-linux-gnu":
    "6b9a3ca15bd1a14613d89ad374d7bd2e020e7a5ac7df2ad0159fd10d8605a182",
  "aarch64-unknown-linux-gnu":
    "13df21530cd9a7b6eb08dc9ee3d8a20ddfc68bf4ab8b06c209d026d59a893291",
  "x86_64-apple-darwin":
    "da5273ffab2c8ea9dcade58c3f9fbf9df8cc43c7838b7d1e65b0a00b8c2e4e06",
  "aarch64-apple-darwin":
    "268742d897c489ab565f7d6d00079ddf27cf5960abae4901dfb9abe51a774474",
  "x86_64-pc-windows-msvc":
    "cf57a88854708ab4db73fbc025cad94bc690edf199302e64c6dcad5723417382",
  "aarch64-pc-windows-msvc":
    "bd6bf7cf6b5f7761336a0ea42cd7c054fe305932a0b0d9a3395d71c08817b145",
};

export function reviewerDistribution(target: string) {
  if (!Object.hasOwn(digests, target)) {
    throw new Error("Unsupported reviewer target: " + target);
  }
  const file =
    `cpython-3.13.18+20261201-${target}-install_only_stripped.tar.gz`;
  return {
    digest: digests[target],
    archive: new URL("../../.build/reviewer/" + file, import.meta.url),
    url:
      "https://github.com/astral-sh/python-build-standalone/releases/download/20261201/" +
      file,
  };
}
