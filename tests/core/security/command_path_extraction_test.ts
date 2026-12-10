/**
 * Tests for shell command path extraction and classification.
 *
 * Validates extractCommandPaths tokenization (quotes, pipes, redirects,
 * operators) and classifyCommandPaths integration with PathClassifier.
 */
import { assertEquals } from "@std/assert";
import {
  classifyCommandPaths,
  extractCommandPaths,
  extractCommandResourcePaths,
  extractSegmentArgumentWords,
  extractSubstitutionSpans,
  splitOnShellOperators,
  splitShellCommandSegments,
} from "../../../src/core/security/command_path_extraction.ts";
import type { ClassificationLevel } from "../../../src/core/types/classification.ts";
import {
  createPathClassifier,
} from "../../../src/core/security/path_classification.ts";
import type {
  FilesystemSecurityConfig,
  WorkspacePaths,
} from "../../../src/core/security/path_classification.ts";
import { join } from "@std/path";

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeConfig(
  paths: Record<string, ClassificationLevel> = {},
  defaultClassification: ClassificationLevel = "CONFIDENTIAL",
): FilesystemSecurityConfig {
  return {
    paths: new Map(Object.entries(paths)),
    defaultClassification,
  };
}

function makeWorkspacePaths(basePath: string): WorkspacePaths {
  return {
    basePath,
    publicPath: join(basePath, "public"),
    internalPath: join(basePath, "internal"),
    confidentialPath: join(basePath, "confidential"),
    restrictedPath: join(basePath, "restricted"),
  };
}

// ─── extractCommandPaths ─────────────────────────────────────────────────────

Deno.test("extractCommandPaths: absolute path", () => {
  const paths = extractCommandPaths("cat /etc/passwd");
  assertEquals(paths, ["/etc/passwd"]);
});

Deno.test("extractCommandPaths: multiple paths", () => {
  const paths = extractCommandPaths("cp /a.txt /b.txt");
  assertEquals(paths.includes("/a.txt"), true);
  assertEquals(paths.includes("/b.txt"), true);
  assertEquals(paths.length, 2);
});

Deno.test("extractCommandPaths: relative ./ path", () => {
  const paths = extractCommandPaths("cat ./local/file.txt");
  assertEquals(paths, ["./local/file.txt"]);
});

Deno.test("extractCommandPaths: relative ../ path", () => {
  const paths = extractCommandPaths("cat ../parent/file.txt");
  assertEquals(paths, ["../parent/file.txt"]);
});

Deno.test("extractCommandPaths: tilde path", () => {
  const paths = extractCommandPaths("cat ~/file");
  assertEquals(paths, ["~/file"]);
});

Deno.test("extractCommandPaths: pipes extract paths from both sides", () => {
  const paths = extractCommandPaths("cat /etc/hosts | grep pattern /var/log");
  assertEquals(paths.includes("/etc/hosts"), true);
  assertEquals(paths.includes("/var/log"), true);
});

Deno.test("extractCommandPaths: redirect target extracted", () => {
  const paths = extractCommandPaths("echo hello > output.txt");
  assertEquals(paths, ["output.txt"]);
});

Deno.test("extractCommandPaths: append redirect target", () => {
  const paths = extractCommandPaths("echo data >> /tmp/log.txt");
  assertEquals(paths, ["/tmp/log.txt"]);
});

Deno.test("extractCommandPaths: input redirect", () => {
  const paths = extractCommandPaths("sort < /tmp/input.txt");
  assertEquals(paths, ["/tmp/input.txt"]);
});

Deno.test("extractCommandPaths: stderr redirect", () => {
  const paths = extractCommandPaths("cmd 2> /tmp/err.log");
  assertEquals(paths, ["/tmp/err.log"]);
});

Deno.test("extractCommandPaths: && chain extracts from both sides", () => {
  const paths = extractCommandPaths("cat /a.txt && cat /b.txt");
  assertEquals(paths.includes("/a.txt"), true);
  assertEquals(paths.includes("/b.txt"), true);
});

Deno.test("extractCommandPaths: semicolon chain", () => {
  const paths = extractCommandPaths("cat /a.txt; cat /b.txt");
  assertEquals(paths.includes("/a.txt"), true);
  assertEquals(paths.includes("/b.txt"), true);
});

Deno.test("extractCommandPaths: || chain", () => {
  const paths = extractCommandPaths("cat /a.txt || cat /b.txt");
  assertEquals(paths.includes("/a.txt"), true);
  assertEquals(paths.includes("/b.txt"), true);
});

Deno.test("extractCommandPaths: single-quoted path with spaces", () => {
  const paths = extractCommandPaths("cat '/path/with spaces/file'");
  assertEquals(paths, ["/path/with spaces/file"]);
});

Deno.test("extractCommandPaths: double-quoted path with spaces", () => {
  const paths = extractCommandPaths('cat "/path/with spaces/file"');
  assertEquals(paths, ["/path/with spaces/file"]);
});

Deno.test("extractCommandPaths: flags ignored", () => {
  const paths = extractCommandPaths("grep -r --include='*.ts' /src");
  assertEquals(paths, ["/src"]);
});

Deno.test("extractCommandPaths: no paths returns empty", () => {
  const paths = extractCommandPaths("echo hello");
  assertEquals(paths, []);
});

Deno.test("extractCommandPaths: Windows drive letter extracted (quoted)", () => {
  const paths = extractCommandPaths("type 'C:\\Users\\file.txt'");
  assertEquals(paths, ["C:\\Users\\file.txt"]);
});

Deno.test("extractCommandPaths: URLs ignored", () => {
  const paths = extractCommandPaths("curl https://example.com");
  assertEquals(paths, []);
});

Deno.test("extractCommandPaths: deduplication", () => {
  const paths = extractCommandPaths("cat /same/file.txt /same/file.txt");
  assertEquals(paths, ["/same/file.txt"]);
});

Deno.test("extractCommandPaths: backslash-escaped space in path", () => {
  const paths = extractCommandPaths("cat /path/with\\ spaces/file");
  assertEquals(paths, ["/path/with spaces/file"]);
});

Deno.test("extractCommandPaths: path with subdirectories but no leading slash", () => {
  const paths = extractCommandPaths("cat src/core/types.ts");
  assertEquals(paths, ["src/core/types.ts"]);
});

Deno.test("extractCommandPaths: mixed flags, paths, and URLs", () => {
  const paths = extractCommandPaths(
    "wget -O /tmp/out.html https://example.com --quiet",
  );
  assertEquals(paths.includes("/tmp/out.html"), true);
  assertEquals(paths.includes("https://example.com"), false);
});

// ─── P1.3: fail-closed evasion handling ──────────────────────────────────────

Deno.test("extractCommandPaths: attached input redirect 'xxd</etc/shadow'", () => {
  const paths = extractCommandPaths("xxd</etc/shadow");
  assertEquals(paths, ["/etc/shadow"]);
});

Deno.test("extractCommandPaths: attached heredoc-style input redirect", () => {
  const paths = extractCommandPaths("cmd<</tmp/in.txt");
  assertEquals(paths, ["/tmp/in.txt"]);
});

Deno.test("extractCommandPaths: trailing ')' metachar stripped from path token", () => {
  const paths = extractCommandPaths("cat $(echo /etc/shadow)");
  assertEquals(paths.includes("/etc/shadow"), true);
});

Deno.test("extractCommandPaths: recurses into $() substitution span", () => {
  const paths = extractCommandPaths("echo $(cat /etc/passwd)");
  assertEquals(paths, ["/etc/passwd"]);
});

Deno.test("extractCommandPaths: recurses into backtick substitution span", () => {
  const paths = extractCommandPaths("echo `cat /etc/passwd`");
  assertEquals(paths, ["/etc/passwd"]);
});

Deno.test("extractCommandPaths: nested $() substitution span", () => {
  const paths = extractCommandPaths("echo $(echo $(cat /etc/shadow))");
  assertEquals(paths.includes("/etc/shadow"), true);
});

Deno.test("extractSubstitutionSpans: extracts $() inner text", () => {
  const spans = extractSubstitutionSpans("cat $(echo /etc/shadow)");
  assertEquals(spans, ["echo /etc/shadow"]);
});

Deno.test("extractSubstitutionSpans: extracts backtick inner text", () => {
  const spans = extractSubstitutionSpans("echo `whoami`");
  assertEquals(spans, ["whoami"]);
});

Deno.test("splitOnShellOperators: does not split operators inside $()", () => {
  const segments = splitOnShellOperators("cat $(printf x | base64 -d)");
  assertEquals(segments, ["cat $(printf x | base64 -d)"]);
});

Deno.test("splitOnShellOperators: still splits top-level pipe outside $()", () => {
  const segments = splitOnShellOperators("cat $(echo a) | grep b");
  assertEquals(segments.length, 2);
});

// ─── classifyCommandPaths ────────────────────────────────────────────────────

Deno.test("classifyCommandPaths: restricted workspace path yields RESTRICTED", () => {
  const workspace = "/tmp/test-workspace";
  const workspacePaths = makeWorkspacePaths(workspace);
  const classifier = createPathClassifier(makeConfig(), workspacePaths);

  const result = classifyCommandPaths({
    paths: [join(workspace, "restricted", "secret.txt")],
    classifier,
    workspaceCwd: workspace,
  });
  assertEquals(result.classification, "RESTRICTED");
});

Deno.test("classifyCommandPaths: max classification wins across multiple paths", () => {
  const workspace = "/tmp/test-workspace";
  const workspacePaths = makeWorkspacePaths(workspace);
  const classifier = createPathClassifier(makeConfig(), workspacePaths);

  const result = classifyCommandPaths({
    paths: [
      join(workspace, "file.txt"),
      join(workspace, "restricted", "secret.txt"),
    ],
    classifier,
    workspaceCwd: workspace,
  });
  assertEquals(result.classification, "RESTRICTED");
});

Deno.test("classifyCommandPaths: relative path resolved against workspaceCwd", () => {
  const workspace = "/tmp/test-workspace";
  const workspacePaths = makeWorkspacePaths(workspace);
  const classifier = createPathClassifier(makeConfig(), workspacePaths);

  const result = classifyCommandPaths({
    paths: ["./restricted/secret.txt"],
    classifier,
    workspaceCwd: workspace,
  });
  assertEquals(result.classification, "RESTRICTED");
});

Deno.test("classifyCommandPaths: SPINE.md triggers RESTRICTED via hardcoded basenames", () => {
  const workspace = "/tmp/test-workspace";
  const classifier = createPathClassifier(makeConfig());

  const result = classifyCommandPaths({
    paths: [join(workspace, "SPINE.md")],
    classifier,
    workspaceCwd: workspace,
  });
  assertEquals(result.classification, "RESTRICTED");
});

Deno.test("classifyCommandPaths: resolvedPaths contains absolute paths", () => {
  const workspace = "/tmp/test-workspace";
  const classifier = createPathClassifier(makeConfig());

  const result = classifyCommandPaths({
    paths: ["./relative.txt", "/absolute.txt"],
    classifier,
    workspaceCwd: workspace,
  });
  assertEquals(result.resolvedPaths.length, 2);
  for (const p of result.resolvedPaths) {
    assertEquals(p.startsWith("/"), true, `Expected absolute path, got: ${p}`);
  }
});

Deno.test("classifyCommandPaths: empty paths returns PUBLIC", () => {
  const classifier = createPathClassifier(makeConfig());

  const result = classifyCommandPaths({
    paths: [],
    classifier,
    workspaceCwd: "/tmp",
  });
  assertEquals(result.classification, "PUBLIC");
  assertEquals(result.resolvedPaths.length, 0);
});

// ─── CRITICAL REGRESSION: run_command must NOT bypass taint escalation ───────
//
// These tests use a classifier WITH resolveCwd (sandbox-aware), which is the
// exact configuration used in production. The bug: remapSandboxPath maps "/"
// to workspacePaths.basePath → PUBLIC, so "ls -al /" succeeds in a PUBLIC
// session without escalation. classifyCommandPaths must use classifyRealPath
// to bypass sandbox remapping.

Deno.test("classifyCommandPaths: root '/' classifies as CONFIDENTIAL (default), NOT PUBLIC — even with sandbox-aware classifier", () => {
  const workspace = "/tmp/test-workspace";
  const workspacePaths = makeWorkspacePaths(workspace);
  // Create classifier WITH resolveCwd — same as production
  const classifier = createPathClassifier(
    makeConfig(),
    workspacePaths,
    { resolveCwd: () => workspace },
  );

  const result = classifyCommandPaths({
    paths: ["/"],
    classifier,
    workspaceCwd: workspace,
  });
  // "/" is the REAL filesystem root, not the sandbox workspace.
  // It must NOT classify as PUBLIC. Default is CONFIDENTIAL.
  assertEquals(
    result.classification,
    "CONFIDENTIAL",
    "REGRESSION: '/' was remapped to workspace basePath via sandbox remapping. " +
      "classifyCommandPaths must use classifyRealPath, not classify.",
  );
});

Deno.test("classifyCommandPaths: /etc/passwd classifies as CONFIDENTIAL with sandbox-aware classifier", () => {
  const workspace = "/tmp/test-workspace";
  const workspacePaths = makeWorkspacePaths(workspace);
  const classifier = createPathClassifier(
    makeConfig(),
    workspacePaths,
    { resolveCwd: () => workspace },
  );

  const result = classifyCommandPaths({
    paths: ["/etc/passwd"],
    classifier,
    workspaceCwd: workspace,
  });
  assertEquals(
    result.classification,
    "CONFIDENTIAL",
    "Real filesystem paths outside workspace must classify at default level, not PUBLIC",
  );
});

Deno.test("classifyCommandPaths: workspace paths still classify correctly with sandbox-aware classifier", () => {
  const workspace = "/tmp/test-workspace";
  const workspacePaths = makeWorkspacePaths(workspace);
  const classifier = createPathClassifier(
    makeConfig(),
    workspacePaths,
    { resolveCwd: () => workspace },
  );

  const result = classifyCommandPaths({
    paths: [join(workspace, "restricted", "secret.txt")],
    classifier,
    workspaceCwd: workspace,
  });
  assertEquals(result.classification, "RESTRICTED");
});

Deno.test("classifyCommandPaths: workspace public dir classifies as PUBLIC (commands CAN run in workspace root)", () => {
  const workspace = "/tmp/test-workspace";
  const workspacePaths = makeWorkspacePaths(workspace);
  const classifier = createPathClassifier(
    makeConfig(),
    workspacePaths,
    { resolveCwd: () => workspace },
  );

  // Simulates no-path command fallback: targetPaths = [workspacePath]
  // where workspacePath is the taint-aware public/ subdir
  const result = classifyCommandPaths({
    paths: [workspacePaths.publicPath],
    classifier,
    workspaceCwd: workspace,
  });
  assertEquals(
    result.classification,
    "PUBLIC",
    "Workspace public path must classify as PUBLIC — commands must run freely in the workspace",
  );
});

Deno.test("classifyCommandPaths: relative path in workspace root classifies at default level without classification subdir", () => {
  const workspace = "/tmp/test-workspace";
  const workspacePaths = makeWorkspacePaths(workspace);
  const classifier = createPathClassifier(
    makeConfig(),
    workspacePaths,
    { resolveCwd: () => workspace },
  );

  // "./myfile.txt" resolved against workspaceCwd → /tmp/test-workspace/myfile.txt
  // This is inside basePath but NOT in any classification subdirectory (public/,
  // internal/, confidential/, restricted/), so it falls through to the default
  // classification (CONFIDENTIAL). Only basePath itself classifies as PUBLIC
  // (structural ancestor rule), not files directly under basePath.
  const result = classifyCommandPaths({
    paths: ["./myfile.txt"],
    classifier,
    workspaceCwd: workspace,
  });
  assertEquals(
    result.classification,
    "CONFIDENTIAL",
    "Files directly under workspace root (not in a classification subdir) classify at default level",
  );
});

// ─── CRITICAL REGRESSION: bare "." and ".." must be extracted and classified ──
//
// When an agent runs `ls -al ..` from within public/, the ".." path must be
// extracted, resolved to the workspace root, and classified as RESTRICTED
// (it contains all classification directories). Without this, a PUBLIC session
// can enumerate confidential/restricted directory names.

Deno.test("extractCommandPaths: bare '..' is recognized as a path", () => {
  const paths = extractCommandPaths("ls -al ..");
  assertEquals(paths, [".."], "bare '..' must be extracted as a path token");
});

Deno.test("extractCommandPaths: bare '.' is recognized as a path", () => {
  const paths = extractCommandPaths("ls -al .");
  assertEquals(paths, ["."], "bare '.' must be extracted as a path token");
});

Deno.test("classifyCommandPaths: '..' from public/ resolves to workspace root → RESTRICTED", () => {
  const workspace = "/tmp/test-workspace";
  const workspacePaths = makeWorkspacePaths(workspace);
  const classifier = createPathClassifier(makeConfig(), workspacePaths);

  // Agent is in public/, runs "ls -al ..": ".." resolves to workspace root
  const result = classifyCommandPaths({
    paths: [".."],
    classifier,
    workspaceCwd: join(workspace, "public"),
  });
  assertEquals(
    result.classification,
    "RESTRICTED",
    "REGRESSION: workspace root contains restricted/ — '..' from public/ must classify as RESTRICTED, not PUBLIC",
  );
});

Deno.test("classifyCommandPaths: '.' from public/ resolves to public/ → PUBLIC", () => {
  const workspace = "/tmp/test-workspace";
  const workspacePaths = makeWorkspacePaths(workspace);
  const classifier = createPathClassifier(makeConfig(), workspacePaths);

  const result = classifyCommandPaths({
    paths: ["."],
    classifier,
    workspaceCwd: join(workspace, "public"),
  });
  assertEquals(
    result.classification,
    "PUBLIC",
    "'.' from public/ must resolve to public/ and classify as PUBLIC",
  );
});

// ─── BUMPERS FALSE POSITIVE: gh CLI args with '/' must not escalate ──────────
//
// `gh api repos/owner/name/releases` extracts `repos/owner/name/releases` as a
// path-like token (contains '/'). When workspaceCwd is the taint-aware subdir
// (e.g. <basePath>/public/), this resolves to <basePath>/public/repos/owner/name/releases
// which is INSIDE publicPath → must classify as PUBLIC, not fall to CONFIDENTIAL default.

Deno.test("classifyCommandPaths: gh api route resolves inside taint-aware CWD → PUBLIC", () => {
  const workspace = "/tmp/test-workspace";
  const workspacePaths = makeWorkspacePaths(workspace);
  const classifier = createPathClassifier(makeConfig(), workspacePaths);

  // Simulate: session taint is PUBLIC, CWD is public/ subdir
  const result = classifyCommandPaths({
    paths: ["repos/owner/name/releases"],
    classifier,
    workspaceCwd: join(workspace, "public"),
  });
  assertEquals(
    result.classification,
    "PUBLIC",
    "gh API route 'repos/owner/name/releases' resolved relative to public/ CWD must classify as PUBLIC",
  );
});

Deno.test("classifyCommandPaths: gh api route with base CWD falls to CONFIDENTIAL default", () => {
  const workspace = "/tmp/test-workspace";
  const workspacePaths = makeWorkspacePaths(workspace);
  const classifier = createPathClassifier(makeConfig(), workspacePaths);

  // If CWD is the base workspace (NOT taint-aware), the path resolves to
  // <basePath>/repos/owner/name/releases — inside basePath but not in any
  // classification subdir → falls to CONFIDENTIAL default. This is the bug
  // when getWorkspacePath returns the base path instead of taint-aware path.
  const result = classifyCommandPaths({
    paths: ["repos/owner/name/releases"],
    classifier,
    workspaceCwd: workspace,
  });
  assertEquals(
    result.classification,
    "CONFIDENTIAL",
    "gh API route resolved against base workspace (not taint-aware) must hit CONFIDENTIAL default — this is the bug scenario",
  );
});

Deno.test("extractCommandPaths: full gh api command extracts route as path", () => {
  const paths = extractCommandPaths("gh api repos/owner/name/releases");
  // "gh" and "api" have no slashes, but "repos/owner/name/releases" does
  assertEquals(paths, ["repos/owner/name/releases"]);
});

Deno.test("classifyCommandPaths: full gh api command with taint-aware CWD → PUBLIC", () => {
  const workspace = "/tmp/test-workspace";
  const workspacePaths = makeWorkspacePaths(workspace);
  const classifier = createPathClassifier(
    makeConfig(),
    workspacePaths,
    { resolveCwd: () => join(workspace, "public") },
  );

  // End-to-end: extract paths from gh command, classify with taint-aware CWD
  const extracted = extractCommandPaths("gh api repos/owner/name/releases");
  const result = classifyCommandPaths({
    paths: extracted,
    classifier,
    workspaceCwd: join(workspace, "public"),
  });
  assertEquals(
    result.classification,
    "PUBLIC",
    "Full gh api command with taint-aware public/ CWD must classify as PUBLIC",
  );
});

Deno.test("classifyCommandPaths: dangerous compound command still escalates", () => {
  const workspace = "/tmp/test-workspace";
  const workspacePaths = makeWorkspacePaths(workspace);
  const classifier = createPathClassifier(makeConfig(), workspacePaths);

  // Even with taint-aware CWD, absolute paths dominate via maxClassification
  const result = classifyCommandPaths({
    paths: ["repos/owner/name", "/etc/passwd"],
    classifier,
    workspaceCwd: join(workspace, "public"),
  });
  assertEquals(
    result.classification,
    "CONFIDENTIAL",
    "Compound command with /etc/passwd must escalate to CONFIDENTIAL regardless of workspace-relative paths",
  );
});

// ─── splitShellCommandSegments ───────────────────────────────────────────────

Deno.test("splitShellCommandSegments: only a single | feeds stdin", () => {
  const segments = splitShellCommandSegments(
    "a | b; c && d || e | f",
  );
  assertEquals(
    segments.map((s) => [s.text.trim(), s.pipedStdin]),
    [
      ["a", false],
      ["b", true],
      ["c", false],
      ["d", false],
      ["e", false],
      ["f", true],
    ],
  );
});

Deno.test("splitShellCommandSegments: quoted and substituted pipes do not split", () => {
  const segments = splitShellCommandSegments(
    "echo 'a | b' $(x | y) | head",
  );
  assertEquals(segments.length, 2);
  assertEquals(segments[1].pipedStdin, true);
});

Deno.test("splitShellCommandSegments: texts match splitOnShellOperators", () => {
  const command = `curl -s "u|v" | head -c 3; echo "a;b" && x || y | z`;
  assertEquals(
    splitShellCommandSegments(command).map((s) => s.text),
    [...splitOnShellOperators(command)],
  );
});

// ─── extractCommandResourcePaths ─────────────────────────────────────────────

Deno.test("extractCommandResourcePaths: inert redirect devices omitted", () => {
  for (
    const command of [
      "cmd 2>/dev/null",
      "cmd 2> /dev/null",
      "cmd >/dev/null",
      "cmd >> /dev/null",
      "cmd &>/dev/null",
      "cmd 2>>/dev/stderr",
      "cmd >/dev/stdout",
      "cmd >/dev/fd/1",
      "cmd 2>/dev/fd/2",
      "cmd </dev/null",
      "cmd < /dev/zero",
      "cmd </dev/urandom",
      "cmd</dev/random",
    ]
  ) {
    assertEquals(extractCommandResourcePaths(command), [], command);
  }
});

Deno.test("extractCommandResourcePaths: data-bearing device paths kept", () => {
  for (
    const [command, path] of [
      ["cat /dev/sda", "/dev/sda"],
      ["cat /dev/null", "/dev/null"],
      ["cmd < /dev/sda", "/dev/sda"],
      ["cmd </dev/mem", "/dev/mem"],
      ["cmd </dev/stdin", "/dev/stdin"],
      ["cmd </dev/fd/3", "/dev/fd/3"],
      ["cmd >/dev/sda", "/dev/sda"],
      ["cmd >/dev/fd/3", "/dev/fd/3"],
      ["cmd >/dev/tty", "/dev/tty"],
      ["cmd >/dev//null", "/dev//null"],
      ["cmd >/dev/null.bak", "/dev/null.bak"],
      ["cmd </dev/zero.img", "/dev/zero.img"],
      ["cmd > /dev/zero/x", "/dev/zero/x"],
    ]
  ) {
    assertEquals(extractCommandResourcePaths(command), [path], command);
  }
});

Deno.test("extractCommandResourcePaths: real paths next to /dev/null kept", () => {
  assertEquals(
    extractCommandResourcePaths("cat /etc/shadow 2>/dev/null > out.txt"),
    ["/etc/shadow", "out.txt"],
  );
});

Deno.test("extractCommandPaths: still reports /dev/null (jail callers unchanged)", () => {
  assertEquals(extractCommandPaths("cmd 2>/dev/null"), ["/dev/null"]);
});

// ─── extractSegmentArgumentWords ─────────────────────────────────────────────

Deno.test("extractSegmentArgumentWords: drops redirects, keeps arguments", () => {
  assertEquals(
    extractSegmentArgumentWords(
      ` head -c "3000" 2>/dev/null < in.txt >out file`,
    ),
    ["head", "-c", "3000", "file"],
  );
});

Deno.test("extractCommandPaths: attached >> and 2>> keep the whole operator", () => {
  assertEquals(extractCommandPaths("cmd >>/etc/log"), ["/etc/log"]);
  assertEquals(extractCommandPaths("cmd 2>>/etc/log"), ["/etc/log"]);
});

Deno.test("extractCommandPaths: word glued to an input redirect is kept", () => {
  assertEquals(
    extractCommandResourcePaths("cat /etc/shadow</dev/null"),
    ["/etc/shadow"],
  );
  assertEquals(
    extractSegmentArgumentWords("cat secret</dev/null"),
    ["cat", "secret"],
  );
});

Deno.test("extractCommandPaths: dd if=/of= operands yield their value", () => {
  assertEquals(
    extractCommandResourcePaths("dd if=/etc/shadow of=/tmp/o bs=1"),
    ["/etc/shadow", "/tmp/o"],
  );
  assertEquals(extractCommandResourcePaths("env /bin/dd if=/dev/sda"), [
    "/bin/dd",
    "/dev/sda",
  ]);
  assertEquals(extractCommandPaths("dd if=in.bin of=out.bin", true), [
    "in.bin",
    "out.bin",
  ]);
  assertEquals(extractCommandResourcePaths("dd if=secret"), []);
  // Any command word: an if=/of= value containing `/` is a path.
  assertEquals(extractCommandResourcePaths("make if=/x"), ["/x"]);
});

Deno.test("extractCommandResourcePaths: wrapped dd if=/of= values are paths", () => {
  for (
    const command of [
      "sudo dd if=/etc/shadow",
      "nice dd if=/etc/shadow",
      "busybox dd if=/etc/shadow",
      "exec dd if=/etc/shadow",
      "time dd if=/etc/shadow",
      "(dd if=/etc/shadow)",
      "{ dd if=/etc/shadow; }",
      "true & dd if=/etc/shadow",
      "true |& dd if=/etc/shadow",
      "xargs dd if=/etc/shadow",
    ]
  ) {
    assertEquals(
      extractCommandResourcePaths(command).includes("/etc/shadow"),
      true,
      command,
    );
  }
});

Deno.test("extractCommandResourcePaths: dd inert devices and bare of=", () => {
  assertEquals(extractCommandResourcePaths("dd if=/dev/zero of=out"), ["out"]);
  assertEquals(extractCommandResourcePaths("dd of=/dev/null"), []);
  assertEquals(extractCommandResourcePaths("dd if=/dev/urandom bs=1"), []);
  assertEquals(extractCommandResourcePaths("dd if=/dev/stdin"), ["/dev/stdin"]);
  assertEquals(extractCommandResourcePaths("dd of=/dev/zero/x"), [
    "/dev/zero/x",
  ]);
  assertEquals(extractCommandResourcePaths("dd if=/dev/null"), []);
  assertEquals(extractCommandResourcePaths("dd of=/dev/urandom"), [
    "/dev/urandom",
  ]);
  assertEquals(extractCommandPaths("dd of=/dev/null"), ["/dev/null"]);
});

Deno.test("extractCommandResourcePaths: dd :// value is a path", () => {
  assertEquals(
    extractCommandResourcePaths("dd if=x://../../../../etc/shadow of=out"),
    ["x://../../../../etc/shadow", "out"],
  );
});
