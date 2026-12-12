/**
 * Shell command classification for run_command security context.
 *
 * Classifies shell commands by recognizing integration CLIs (gh → GitHub),
 * GitHub domain patterns (api.github.com, github.com), and filesystem paths.
 * Used by the security context assembly to determine resource classification
 * for run_command tool calls.
 *
 * @module
 */

import type { ClassificationLevel } from "../../core/types/classification.ts";
import { maxClassification } from "../../core/types/classification.ts";
import {
  classifyCommandPaths,
  extractCommandResourcePaths,
  extractSegmentArgumentWords,
  isInertDdDeviceOperand,
  splitShellCommandSegments,
} from "../../core/security/command_path_extraction.ts";
import type { ShellCommandSegment } from "../../core/security/command_path_extraction.ts";
import { DEFAULT_PATH_CLASSIFICATION } from "../../core/security/mod.ts";
import type { ParsedToolCall } from "../orchestrator/orchestrator_types.ts";
import { createLogger } from "../../core/logger/mod.ts";
import type { CheckoutCommandDirectory, SecurityContextConfig } from "./security_context.ts";

const log = createLogger("command-classification");

// Only positional filenames, optionally after "--". Shell expansions, redirects,
// option arguments and commands with other interpretations keep the opaque floor.
function literalCheckoutReads(segment: string): string[] | undefined {
  const source = segment.trim();
  if (!/^[A-Za-z0-9_./'" \t-]+$/.test(source)) return;
  const words = extractSegmentArgumentWords(source);
  if (!["cat", "head", "tail"].includes(words[0])) return;
  const files = words.slice(words[1] === "--" ? 2 : 1);
  return files.length && files.every(word => /^[A-Za-z0-9_.][A-Za-z0-9_./ -]*$/.test(word))
    ? files : undefined;
}

/** These simple read/echo stages preserve the shell's directory and command bindings. */
function preservesCheckoutDirectory(segment: string): boolean {
  return /^[ \t]*(?:grep|cat|head|tail|ls|pwd|echo)(?:[ \t]+[A-Za-z0-9_./'":=,+@%?* \t-]*)?[ \t]*$/.test(segment);
}

/** No-classification sentinel result. */
const NO_RESOURCE_CLASSIFICATION = {
  classification: null as ClassificationLevel | null,
  operation: null as "read" | "write" | null,
  param: null as string | null,
};

/**
 * Map of CLI executable names to integration tool prefixes.
 *
 * When `run_command` invokes a CLI tool that belongs to a configured
 * integration (e.g. `gh` → GitHub), the command should be classified
 * using the integration's classification — not by treating API route
 * segments as filesystem paths. `gh api repos/owner/name/releases`
 * is a GitHub API call, not a filesystem access to `repos/owner/name/`.
 */
const CLI_TO_INTEGRATION_PREFIX: ReadonlyMap<string, string> = new Map([
  ["gh", "github_"],
]);

/** Pattern matching `VAR=value` env variable assignments before executables. */
const ENV_ASSIGNMENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Executables that read arbitrary filesystem or network resources. When one of
 * these appears in a segment and no concrete resource path is recognized (the
 * target is hidden behind a variable or substitution), the segment must fail
 * closed to the filesystem default rather than silently resolving to PUBLIC.
 */
const DATA_READING_EXECUTABLES: ReadonlySet<string> = new Set([
  "cat",
  "dd",
  "xxd",
  "od",
  "hexdump",
  "base64",
  "head",
  "tail",
  "less",
  "more",
  "strings",
  "curl",
  "wget",
  "scp",
  "sftp",
  "nc",
]);

/** Known options of an executable that may run as a stdin-only pipe stage. */
interface StdinStageOptions {
  /** Options that consume the next word as a non-file value (`head -c`). */
  readonly valued: ReadonlySet<string>;
  /** Options that take no value (`head -q`). */
  readonly flags: ReadonlySet<string>;
  /** Pattern an attached value must match (`-c5`); xxd allows digits only. */
  readonly attachedValue: RegExp;
}

/** Build a {@link StdinStageOptions} entry. */
function stageOptions(
  valued: readonly string[],
  flags: readonly string[],
  attachedValue: RegExp = STDIN_STAGE_OPTION_VALUE,
): StdinStageOptions {
  return { valued: new Set(valued), flags: new Set(flags), attachedValue };
}

/**
 * Accepted values for a listed option: a count with an optional unit suffix
 * (`3000`, `-40`, `+5`, `1K`) or a short format code (`x1`, `d`). Anything
 * else may be a file name and is treated as a file operand.
 */
const STDIN_STAGE_OPTION_VALUE =
  /^(?:[+-]?\d+[A-Za-z]*|[A-Za-z][A-Za-z0-9]{0,3})$/;

/**
 * xxd matches long options by prefix (`-colsX` is `-cols` and takes the NEXT
 * word as its count), so an attached xxd value is accepted only as digits.
 */
const XXD_ATTACHED_VALUE = /^\d+$/;

/**
 * Known options per data-reading executable that may run as a stdin-only pipe
 * stage. Any other option word refuses the exemption, because an unlisted
 * option may take a value and swallow the next word (`strings -s -n abc`
 * reads `abc`). Executables absent from the map (`curl`, `nc`, `scp`, …)
 * never get the exemption. Options that take a FILE (`hexdump -f`) or an
 * optional attached-only value (`od -w`) are deliberately not listed.
 */
const STDIN_STAGE_OPTIONS: ReadonlyMap<string, StdinStageOptions> = new Map([
  [
    "cat",
    stageOptions([], [
      "-A",
      "-b",
      "-e",
      "-E",
      "-n",
      "-s",
      "-t",
      "-T",
      "-u",
      "-v",
    ]),
  ],
  ["less", stageOptions([], [])],
  ["more", stageOptions([], [])],
  ["dd", stageOptions([], [])],
  [
    "head",
    stageOptions(["-c", "-n", "--bytes", "--lines"], [
      "-q",
      "-v",
      "-z",
      "--quiet",
      "--silent",
      "--verbose",
      "--zero-terminated",
    ]),
  ],
  [
    "tail",
    stageOptions(["-c", "-n", "-s", "--bytes", "--lines", "--pid"], [
      "-f",
      "-F",
      "-q",
      "-v",
      "-z",
      "--follow",
      "--retry",
      "--quiet",
      "--silent",
      "--verbose",
      "--zero-terminated",
    ]),
  ],
  [
    "xxd",
    stageOptions(["-c", "-cols", "-g", "-groupsize", "-l", "-len", "-o"], [
      "-a",
      "-b",
      "-C",
      "-d",
      "-E",
      "-e",
      "-i",
      "-p",
      "-ps",
      "-plain",
      "-postscript",
      "-u",
    ], XXD_ATTACHED_VALUE),
  ],
  [
    "od",
    stageOptions(["-A", "-j", "-N", "-S", "-t"], [
      "-a",
      "-b",
      "-c",
      "-d",
      "-f",
      "-i",
      "-l",
      "-o",
      "-s",
      "-v",
      "-x",
    ]),
  ],
  [
    "hexdump",
    stageOptions(["-n", "-s", "-e"], [
      "-b",
      "-c",
      "-C",
      "-d",
      "-o",
      "-v",
      "-x",
    ]),
  ],
  [
    "base64",
    stageOptions(["-w", "--wrap"], [
      "-d",
      "-i",
      "--decode",
      "--ignore-garbage",
    ]),
  ],
  [
    "strings",
    stageOptions(["-n", "-t", "-e", "--bytes", "--radix"], [
      "-a",
      "-d",
      "-f",
      "-o",
      "-w",
      "--all",
      "--data",
      "--print-file-name",
      "--include-all-whitespace",
    ]),
  ],
]);

/** `dd` operands that set sizes or flags; `if=`/`of=` name files and are absent. */
const DD_VALUE_OPERAND =
  /^(?:bs|ibs|obs|cbs|count|skip|seek|iseek|oseek|conv|iflag|oflag|status)=/;

/**
 * Syntax that makes a pipe stage's sources unknowable to the word scan:
 * any shell-active character (expansion, globbing, background `&`, grouping,
 * comments, escapes), a newline (a second command), or a quoted `<`/`>` (a
 * filename the tokenizer cannot tell from a redirect).
 */
const STDIN_STAGE_UNSAFE_SYNTAX =
  /[$&{}*?[~#()\\\r\n]|(["'])[^"']*[<>][^"']*\1/;

/**
 * True when a `|`-fed stage reads only its stdin: a data-reading executable
 * whose every argument is a flag or a flag's value, with no file operand.
 * Its stdin is the previous stage's output, classified through that stage,
 * so the stage targets no resource of its own.
 */
function isStdinOnlyPipeStage(
  stage: ShellCommandSegment,
  executable: string | null,
): boolean {
  if (!stage.pipedStdin || executable === null) return false;
  const options = STDIN_STAGE_OPTIONS.get(executable);
  if (options === undefined) return false;
  if (STDIN_STAGE_UNSAFE_SYNTAX.test(stage.text)) return false;
  const words = extractSegmentArgumentWords(stage.text);
  return !hasFileOperand(words.slice(commandWordIndex(words) + 1), {
    executable,
    options,
  });
}

/** Index of the command word, skipping `command`, `env` and `VAR=value`. */
function commandWordIndex(words: readonly string[]): number {
  return words.findIndex((word) =>
    word !== "command" && word !== "env" && !ENV_ASSIGNMENT_PATTERN.test(word)
  );
}

/**
 * True when an argument list contains a word that may name a file: any
 * non-flag word other than `-` (stdin), a listed option's non-strict value, a
 * `dd` value or inert-device operand, any unknown option word, or anything
 * after `--`.
 */
function hasFileOperand(
  args: readonly string[],
  opts: {
    readonly executable: string;
    readonly options: StdinStageOptions;
  },
): boolean {
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    if (word === "--") return i + 1 < args.length;
    if (word === "-") continue;
    if (opts.options.valued.has(word)) {
      i++;
      if (i < args.length && !STDIN_STAGE_OPTION_VALUE.test(args[i])) {
        return true;
      }
    } else if (word.startsWith("-")) {
      if (!isKnownStandaloneOption(word, opts.options)) return true;
    } else if (!isDdNonFileOperand(opts.executable, word)) return true;
  }
  return false;
}

/** Purely numeric line-count shorthand (`head -40`). */
const NUMERIC_OPTION = /^-\d+$/;

/**
 * True when an option word stands alone: a known flag, a numeric shorthand,
 * or a listed valued option with a strict attached value (`-c5`, `--bytes=5`).
 */
function isKnownStandaloneOption(
  word: string,
  options: StdinStageOptions,
): boolean {
  if (options.flags.has(word) || NUMERIC_OPTION.test(word)) return true;
  const eq = word.indexOf("=");
  const [name, value] = word.startsWith("--") && eq > 0
    ? [word.slice(0, eq), word.slice(eq + 1)]
    : [word.slice(0, 2), word.slice(2)];
  if (!word.startsWith("--") && word.length <= 2) return false;
  return options.valued.has(name) && options.attachedValue.test(value);
}

/**
 * True when every `dd` operand is recognised after tokenising: a size or flag
 * operand, an `of=` target, or an `if=` whose value is extracted as a path
 * (contains `/`) or is an inert device. Shell-active syntax (brace expansion,
 * `if$E=`, `$HOME`) is never recognised, so the data-reading floor stays on.
 */
function isRecognisedDdInvocation(segment: string): boolean {
  if (STDIN_STAGE_UNSAFE_SYNTAX.test(segment)) return false;
  const words = extractSegmentArgumentWords(segment);
  return words.slice(commandWordIndex(words) + 1).every((word) =>
    DD_VALUE_OPERAND.test(word) || DD_OUTPUT_OPERAND.test(word) ||
    DD_PATH_INPUT_OPERAND.test(word) || isInertDdDeviceOperand(word)
  );
}

/** `dd` write target operand with a value. */
const DD_OUTPUT_OPERAND = /^of=.+$/;

/** `dd` input operand whose value path extraction recognises as a path. */
const DD_PATH_INPUT_OPERAND = /^if=.*\//;

/** True for a `dd` size/flag operand or an inert-device `if=`/`of=` operand. */
function isDdNonFileOperand(executable: string, word: string): boolean {
  return executable === "dd" &&
    (DD_VALUE_OPERAND.test(word) || isInertDdDeviceOperand(word));
}

/**
 * Detect command-substitution or variable-only argument syntax that hides the
 * real resource target from path extraction. Presence of `$( … )`, backticks,
 * or a `$VAR`-only argument means the modeled extraction cannot see the
 * resource, so the segment classification must fail closed.
 */
function hasUnmodeledSubstitution(segment: string): boolean {
  if (segment.includes("$(") || segment.includes("`")) return true;
  if (DD_VARIABLE_OPERAND.test(segment)) return true;
  return /(^|\s)["']?\$\{?[A-Za-z_]/.test(segment);
}

/** A `dd`-style `if=`/`of=` operand whose value expands a variable. */
const DD_VARIABLE_OPERAND = /(^|\s)["']?(?:if|of)=\S*\$/;

/** Non-stateful test for the presence of an http(s) URL in a segment. */
function segmentHasUrl(segment: string): boolean {
  return /https?:\/\/[^\s"']+/.test(segment);
}

/**
 * True when a data-reading executable has a non-flag operand that path
 * extraction could not classify, meaning it reads a resource we cannot model
 * (e.g. `cat secret`). Excludes flag-only invocations (`head -200`, reading
 * stdin) and URL targets (handled by the domain step), so neither fails closed.
 */
function hasOpaqueDataReadingOperand(
  segment: string,
  executable: string | null,
): boolean {
  if (executable === null || !DATA_READING_EXECUTABLES.has(executable)) {
    return false;
  }
  if (segmentHasUrl(segment)) return false;
  return segmentHasNonFlagOperand(segment);
}

/** True when a segment has at least one bareword operand after the executable. */
function segmentHasNonFlagOperand(segment: string): boolean {
  const tokens = segment.trim().split(/\s+/);
  let seenExecutable = false;
  for (const token of tokens) {
    if (token.length === 0) continue;
    if (!seenExecutable) {
      if (token === "command" || token === "env") continue;
      if (ENV_ASSIGNMENT_PATTERN.test(token)) continue;
      seenExecutable = true;
      continue;
    }
    if (!token.startsWith("-")) return true;
  }
  return false;
}

/**
 * Extract the base executable name from the first token of a command segment.
 *
 * Handles: `gh`, `/usr/bin/gh`, `command gh`, `env gh`,
 * and skips env var assignments: `GH_TOKEN="" gh`, `NO_COLOR=1 gh`.
 */
function extractSegmentExecutable(segment: string): string | null {
  const trimmed = segment.trimStart();
  const tokens = trimmed.split(/\s+/);
  for (const token of tokens) {
    if (token === "command" || token === "env") continue;
    // Skip environment variable assignments: GH_TOKEN="", NO_COLOR=1, etc.
    if (ENV_ASSIGNMENT_PATTERN.test(token)) continue;
    // Strip path prefix: /usr/bin/gh → gh
    const basename = token.includes("/") ? token.split("/").pop()! : token;
    return basename;
  }
  return null;
}

/** URL pattern to extract URLs from command segments. */
const URL_PATTERN = /https?:\/\/[^\s"']+/g;

/**
 * Extract owner/repo from a command segment referencing a GitHub resource.
 *
 * Recognizes patterns:
 * - `/repos/owner/repo/...` (API paths)
 * - `repos/owner/repo/...` (bare API paths in gh CLI)
 * - `--repo owner/repo` (gh CLI flag)
 * - `github.com/owner/repo` (URLs)
 * - `raw.githubusercontent.com/owner/repo` (raw URLs)
 */
const REPO_PATTERNS: readonly RegExp[] = [
  /\/repos\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)/,
  /\brepos\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)/,
  /--repo\s+([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)/,
  /github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)/,
  /raw\.githubusercontent\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)/,
];

/** Extract the repo full name (owner/repo) from a command segment. */
function extractRepoFromSegment(segment: string): string | null {
  for (const pattern of REPO_PATTERNS) {
    const match = segment.match(pattern);
    if (match) return `${match[1]}/${match[2]}`;
  }
  return null;
}

/**
 * Resolve repo-level classification for a GitHub resource in a command.
 *
 * Extracts owner/repo from the segment and looks it up in the
 * repo classification cache (populated by prior github_* tool calls).
 * Returns null if no repo is found or the repo isn't cached.
 */
function resolveRepoClassification(
  segment: string,
  config: SecurityContextConfig,
): ClassificationLevel | null {
  const repoFullName = extractRepoFromSegment(segment);
  if (!repoFullName || !config.classifyGitHubRepo) return null;
  const repoLevel = config.classifyGitHubRepo(repoFullName);
  if (repoLevel !== null) {
    log.debug("resolveRepoClassification resolved repo resource", {
      operation: "resolveRepoClassification",
      repo: repoFullName,
      classification: repoLevel,
    });
  }
  return repoLevel;
}

/**
 * Classify URLs in a command segment via the domain classifier.
 *
 * Extracts all URLs from the segment and classifies each through the
 * domain classifier — the same classifier used by web_fetch and browser
 * tools. Returns the highest classification across all URLs, or null
 * if no URLs are found or no domain classifier is configured.
 */
function classifySegmentUrls(
  segment: string,
  config: SecurityContextConfig,
): ClassificationLevel | null {
  if (!config.domainClassifier) return null;
  const urls = segment.match(URL_PATTERN);
  if (!urls || urls.length === 0) return null;

  let highest: ClassificationLevel | null = null;
  for (const url of urls) {
    const result = config.domainClassifier.classify(url);
    log.debug("classifySegmentUrls classified URL resource", {
      operation: "classifySegmentUrls",
      url: url.slice(0, 120),
      classification: result.classification,
      source: result.source,
    });
    if (highest === null) {
      highest = result.classification;
    } else {
      highest = maxClassification(highest, result.classification);
    }
  }
  return highest;
}

/**
 * Recognize a CLI executable as belonging to a known integration.
 *
 * When the executable is a known integration CLI (e.g. `gh` → GitHub),
 * returns the integration prefix. The caller uses this to look up the
 * integration's classification as a fallback after resource-level checks.
 */
function resolveExecutableIntegrationPrefix(
  executable: string | null,
): string | null {
  if (!executable) return null;
  return CLI_TO_INTEGRATION_PREFIX.get(executable) ?? null;
}

/**
 * Classify a single command segment by identifying its target resource.
 *
 * Every command targets a resource. The resource's classification gates
 * execution. Classification priority (resource-first):
 *
 * 1. **Resource-level**: repo classification from cache (most specific)
 * 2. **Domain-level**: URLs classified via domain classifier (same as web_fetch)
 * 3. **Integration fallback**: CLI executable maps to integration prefix
 * 4. **Filesystem**: extract paths and classify against path classifier
 */
function classifyCommandSegment(
  stage: ShellCommandSegment,
  config: SecurityContextConfig,
  workspacePath: string,
  checkout?: CheckoutCommandDirectory,
): ClassificationLevel {
  const segment = stage.text;
  const executable = extractSegmentExecutable(segment);
  const integrationPrefix = resolveExecutableIntegrationPrefix(executable);

  // 1. Resource-level: repo classification from cache (most specific).
  const repoLevel = resolveRepoClassification(segment, config);
  if (repoLevel !== null) {
    log.debug("classifyCommandSegment resolved resource via repo cache", {
      operation: "classifyCommandSegment",
      segment: segment.slice(0, 120),
      classification: repoLevel,
    });
    return repoLevel;
  }

  // 2. Domain-level: classify URLs via domain classifier.
  const domainLevel = classifySegmentUrls(segment, config);
  if (domainLevel !== null) {
    log.debug(
      "classifyCommandSegment resolved resource via domain classifier",
      {
        operation: "classifyCommandSegment",
        segment: segment.slice(0, 120),
        classification: domainLevel,
      },
    );
    return domainLevel;
  }

  // 3. Integration fallback: known CLI executable with no URL/repo to classify.
  if (integrationPrefix !== null) {
    const level = config.integrationClassifications?.get(integrationPrefix) ??
      "PUBLIC";
    log.debug(
      "classifyCommandSegment resolved via integration prefix fallback",
      {
        operation: "classifyCommandSegment",
        segment: segment.slice(0, 120),
        executable,
        prefix: integrationPrefix,
        classification: level,
      },
    );
    return level;
  }

  // 4. Filesystem: extract paths and classify against path classifier.
  return classifySegmentFilesystem(stage, {
    executable,
    config,
    workspacePath,
    checkout,
  });
}

/**
 * Classify a segment by the filesystem paths it names, then apply the
 * opaque-resource floor. A `|`-fed stage that reads only its stdin names no
 * resource of its own and is exempt from the data-reading floor (never from
 * the substitution floor).
 */
function classifySegmentFilesystem(
  stage: ShellCommandSegment,
  opts: {
    readonly executable: string | null;
    readonly config: SecurityContextConfig;
    readonly workspacePath: string;
    readonly checkout?: CheckoutCommandDirectory;
  },
): ClassificationLevel {
  const segment = stage.text;
  const literals = opts.checkout && literalCheckoutReads(segment);
  const paths = literals ?? extractCommandResourcePaths(segment);
  const pathLevel = paths.length === 0 ? "PUBLIC" : classifyCommandPaths({
    paths,
    classifier: opts.config.pathClassifier!,
    workspaceCwd: opts.workspacePath,
  }).classification;
  const stdinOnlyStage = paths.length === 0 &&
    isStdinOnlyPipeStage(stage, opts.executable);
  const unverifiedFile = literals?.some(file => !opts.checkout?.hasFile(file));
  const level = applyOpaqueResourceFloor({
    segment,
    executable: opts.executable,
    pathLevel: unverifiedFile ? maxClassification(pathLevel, DEFAULT_PATH_CLASSIFICATION) : pathLevel,
    dataReadingFloorApplies: (paths.length === 0 && !stdinOnlyStage) ||
      (opts.executable === "dd" && !isRecognisedDdInvocation(segment)),
  });
  logFilesystemResolution(stage, {
    pathCount: paths.length,
    stdinOnlyStage,
    level,
  });
  return level;
}

/** Log the filesystem-step decision for a segment with its inputs. */
function logFilesystemResolution(
  stage: ShellCommandSegment,
  decision: {
    readonly pathCount: number;
    readonly stdinOnlyStage: boolean;
    readonly level: ClassificationLevel;
  },
): void {
  log.debug("classifyCommandSegment resolved resource via filesystem paths", {
    operation: "classifyCommandSegment",
    segment: stage.text.slice(0, 120),
    pathCount: decision.pathCount,
    pipedStdin: stage.pipedStdin,
    stdinOnlyStage: decision.stdinOnlyStage,
    classification: decision.level,
  });
}

/**
 * Raise a segment's classification to the filesystem default when its real
 * resource target is opaque to path extraction.
 *
 * Fail-closed cases:
 * - Command substitution / variable-only args (`cat $(printf … | base64 -d)`,
 *   `cat "$f"`): the modeled extraction cannot see the resource at all.
 * - A data-reading executable (`cat`, `dd`, `curl`, …) that extracted NO
 *   concrete path — its target is hidden, so default-deny. The caller turns
 *   this off (`dataReadingFloorApplies: false`) when a path was extracted or
 *   when the segment is a `|`-fed stage reading only its stdin.
 *
 * When a concrete path WAS extracted, its classification is trusted (a PUBLIC
 * workspace file stays PUBLIC). `maxClassification` ensures an exact-mapped
 * RESTRICTED resource is never downgraded by this floor.
 */
function applyOpaqueResourceFloor(opts: {
  readonly segment: string;
  readonly executable: string | null;
  readonly pathLevel: ClassificationLevel;
  readonly dataReadingFloorApplies: boolean;
}): ClassificationLevel {
  const { segment, executable, pathLevel } = opts;
  const dataReadingHidden = opts.dataReadingFloorApplies &&
    hasOpaqueDataReadingOperand(segment, executable);
  if (!hasUnmodeledSubstitution(segment) && !dataReadingHidden) {
    return pathLevel;
  }
  const floored = maxClassification(pathLevel, DEFAULT_PATH_CLASSIFICATION);
  if (floored !== pathLevel) {
    log.warn("classifyCommandSegment opaque resource forced to fs default", {
      operation: "classifyCommandSegment",
      segment: segment.slice(0, 120),
      executable,
      from: pathLevel,
      to: floored,
    });
  }
  return floored;
}

/** Resource classification result shape. */
type ResourceClassResult = {
  classification: ClassificationLevel | null;
  operation: "read" | "write" | null;
  param: string | null;
};

/**
 * Classify a `run_command` tool call by splitting on shell operators
 * and classifying each segment independently.
 *
 * Integration CLI segments (e.g. `gh api repos/owner/name`) use the
 * integration's configured classification. GitHub domain URLs (e.g.
 * `curl api.github.com/repos/...`) are recognized regardless of executable.
 * Other segments extract filesystem paths and classify against the path
 * classifier. `maxClassification` across all segments ensures dangerous
 * paths in ANY segment still escalate.
 */
export function classifyShellCommandResource(
  call: ParsedToolCall,
  config: SecurityContextConfig,
): ResourceClassResult {
  if (call.name !== "run_command") return NO_RESOURCE_CLASSIFICATION;
  const command = call.args.command as string | undefined;
  if (!command || !config.pathClassifier) return NO_RESOURCE_CLASSIFICATION;
  const checkout = config.getCheckoutCommandDirectory?.(call.args);
  if (checkout === null) return { classification: "RESTRICTED", operation: "write", param: command };
  const workspacePath = checkout?.path ?? config.getWorkspacePath?.() ?? null;
  if (!workspacePath) return NO_RESOURCE_CLASSIFICATION;

  const segments = splitShellCommandSegments(command);
  // Only refine an opaque filename when the whole command preserves the
  // modeled context. An opaque suffix must retain the command's original floor.
  const literalDirectory = checkout && segments.every(stage => preservesCheckoutDirectory(stage.text))
    ? checkout : undefined;
  let highest: ClassificationLevel = "PUBLIC";
  for (const segment of segments) {
    const level = classifyCommandSegment(segment, config, workspacePath, literalDirectory);
    const escalated = maxClassification(highest, level);
    if (escalated !== highest) {
      log.debug(
        "classifyShellCommandResource segment escalated classification",
        {
          operation: "classifyShellCommandResource",
          segment: segment.text.slice(0, 80),
          from: highest,
          to: escalated,
        },
      );
    }
    highest = escalated;
  }

  // If no segments produced any paths and no integration was recognized,
  // fall back to classifying the workspace path itself.
  if (segments.length === 0) {
    const result = classifyCommandPaths({
      paths: [workspacePath],
      classifier: config.pathClassifier,
      workspaceCwd: workspacePath,
    });
    log.debug(
      "classifyShellCommandResource fallback workspace classification",
      {
        operation: "classifyShellCommandResource",
        classification: result.classification,
      },
    );
    highest = result.classification;
  }

  log.debug("classifyShellCommandResource result", {
    operation: "classifyShellCommandResource",
    command: command.slice(0, 120),
    classification: highest,
    segmentCount: segments.length,
  });
  return {
    classification: highest,
    operation: "write",
    param: command,
  };
}
