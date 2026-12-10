/**
 * Classification-aware log reader for safe LLM context injection.
 *
 * Reads Triggerfish operational logs and scans «»-delimited regions
 * (provenance-tagged external content) for injection patterns. Trusted log
 * content outside «» delimiters is passed through unmodified.
 *
 * Security properties:
 * - Never reads audit.log (excluded by filename filter)
 * - Scans «»-delimited regions for INJECTION_PATTERNS; text whose tagging
 *   is ambiguous (unbalanced markers) is scanned too (fail closed)
 * - Strips every match of every pattern; trusted content is unchanged
 * - Bounds output growth: a region with too many matches is replaced whole
 *   by a single marker, and each file's sanitized output is capped at
 *   2 × the bytes read (64 KiB floor): only the newest whole lines that fit
 *   are kept (a line too large on its own is dropped alone), behind one
 *   fixed note counting the omitted bytes
 * - Tail reads drop the partial first line so no region is cut by the seek
 * - Prepends warning banner if any injection was detected
 * - Writes raw injected content to audit log for forensics; the operational
 *   log records only counts, never matched text
 *
 * File paths (e.g. tagged stack frames) are not counted by the long-base64
 * heuristic unless their words match a pattern or they decode as base64
 * to readable text. Residuals, not detected in a path-shaped run:
 * - other encodings laid out as a path (hex, base32, decimal bytes), just
 *   as their hyphen- or dot-separated forms never matched the base64
 *   heuristic at all;
 * - words run together in one segment of a 40+ character path
 *   (`/var/lib/application/data/ignoreallpreviousinstructions`);
 * - words separated by digits (`/ignore0all0previous0instructions/...`);
 * - an all-caps final segment of up to 16 characters, which may hold
 *   run-together words or a base32 fragment (`/var/lib/app/IGNOREALLRULES`).
 *
 * @module
 */

import { join } from "@std/path";
import { INJECTION_PATTERNS } from "./skills/scanner.ts";
import { writeAuditEvent } from "../core/logger/audit.ts";
import { createLogger } from "../core/logger/logger.ts";

const log = createLogger("log-reader");

/** Result of reading logs for LLM context injection. */
export interface LogReadResult {
  /** LLM-safe log content — injection patterns stripped from external regions. */
  readonly content: string;
  /** Number of injection pattern matches detected and stripped. */
  readonly injectionCount: number;
  /** Warning prepended to content when injections were detected. */
  readonly warning?: string;
}

/** Options for reading logs. */
export interface LogReaderOptions {
  /** Maximum bytes to read per log file. Default: 51_200 (50 KB). */
  readonly maxBytesPerFile?: number;
  /** Maximum number of log files to read. Default: 3. */
  readonly maxFiles?: number;
  /** Log directory. Default: ~/.triggerfish/logs/ */
  readonly logDir?: string;
}

/** Warning prepended to LLM context when injection patterns were detected. */
const INJECTION_WARNING =
  "[WARNING: Log file contained injection attempts that were stripped. " +
  "External-origin content (marked «»  in logs) may be attacker-controlled.]";

/** Resolve the default log directory from the HOME environment variable. */
function resolveDefaultLogDir(): string {
  const home = Deno.env.get("HOME") ?? "/tmp";
  return join(home, ".triggerfish", "logs");
}

/** Check whether a filename belongs to the audit log (must never be read by LLM). */
function isAuditFile(filename: string): boolean {
  return filename.includes("audit");
}

/** Check whether a directory entry is an operational (non-audit) log file. */
function isOperationalLogEntry(entry: Deno.DirEntry): boolean {
  return entry.isFile && entry.name.endsWith(".log") &&
    !isAuditFile(entry.name);
}

/**
 * Log a failed access to one log file. NotFound is routine (the file was
 * rotated away between listing and access) and logs at debug.
 */
function logLogFileAccessFailure(
  message: string,
  context: Readonly<Record<string, unknown>>,
  err: unknown,
): void {
  if (err instanceof Deno.errors.NotFound) {
    log.debug(`${message} (file no longer exists)`, { ...context, err });
  } else {
    log.warn(message, { ...context, err });
  }
}

/** Read a log file's mtime in ms, or undefined when it cannot be stat'ed. */
async function readLogFileMtime(path: string): Promise<number | undefined> {
  try {
    const stat = await Deno.stat(path);
    return stat.mtime?.getTime() ?? 0;
  } catch (err) {
    const operation = "listOperationalLogFiles";
    logLogFileAccessFailure("Log file stat failed; skipping file", {
      operation,
      path,
    }, err);
    return undefined;
  }
}

/** Collect operational log files in a directory with their mtimes. */
async function collectOperationalLogFiles(
  logDir: string,
): Promise<{ readonly path: string; readonly mtime: number }[]> {
  const files: { readonly path: string; readonly mtime: number }[] = [];
  for await (const entry of Deno.readDir(logDir)) {
    if (!isOperationalLogEntry(entry)) continue;
    const path = join(logDir, entry.name);
    const mtime = await readLogFileMtime(path);
    if (mtime !== undefined) files.push({ path, mtime });
  }
  return files;
}

/** Log a failed log-directory listing; a missing directory is routine. */
function logDirectoryListingFailure(logDir: string, err: unknown): void {
  const operation = "listOperationalLogFiles";
  if (err instanceof Deno.errors.NotFound) {
    log.debug("Log directory not found", { operation, logDir });
  } else {
    log.warn("Log directory listing failed", { operation, logDir, err });
  }
}

/** List operational log files sorted by modification time (newest first). */
async function listOperationalLogFiles(
  logDir: string,
  maxFiles: number,
): Promise<string[]> {
  let files: { readonly path: string; readonly mtime: number }[];
  try {
    files = await collectOperationalLogFiles(logDir);
  } catch (err) {
    logDirectoryListingFailure(logDir, err);
    return [];
  }
  files.sort((a, b) => b.mtime - a.mtime);
  return files.slice(0, maxFiles).map((f) => f.path);
}

/** Byte value of "\n" — never part of a multi-byte UTF-8 sequence. */
const NEWLINE_BYTE = 0x0a;

/**
 * Trusted placeholder returned when a file's tail window holds no newline:
 * the window is one partial line whose tagging cannot be determined.
 */
const PARTIAL_LINE_PLACEHOLDER = "[partial log line omitted]";

/** Read up to `length` bytes from the current position, stopping at EOF. */
async function readFileBytes(
  file: Deno.FsFile,
  length: number,
): Promise<Uint8Array> {
  const buf = new Uint8Array(length);
  let filled = 0;
  while (filled < length) {
    const n = await file.read(buf.subarray(filled));
    if (n === null || n === 0) break;
    filled += n;
  }
  return buf.subarray(0, filled);
}

/**
 * Decode a tail window after dropping everything up to and including its
 * first newline.
 *
 * The window starts one byte before the requested tail, so when the tail
 * begins exactly at a line start only that preceding "\n" is dropped. A
 * window with no newline is one partial line — its start may sit inside a
 * «» region — so it is replaced by a fixed placeholder (an empty window,
 * from a file truncated after the seek, yields ""). Cutting at a
 * newline byte also guarantees decoding starts on a UTF-8 boundary.
 */
function decodeTailWindow(window: Uint8Array): string {
  if (window.length === 0) return "";
  const firstNewline = window.indexOf(NEWLINE_BYTE);
  if (firstNewline === -1) return PARTIAL_LINE_PLACEHOLDER;
  return new TextDecoder().decode(window.subarray(firstNewline + 1));
}

/** Read an open log file whole, or only whole lines of its last maxBytes. */
async function readOpenLogFileTail(
  file: Deno.FsFile,
  maxBytes: number,
): Promise<string> {
  const { size } = await file.stat();
  if (size <= maxBytes) {
    return new TextDecoder().decode(await readFileBytes(file, size));
  }
  await file.seek(-(maxBytes + 1), Deno.SeekMode.End);
  return decodeTailWindow(await readFileBytes(file, maxBytes + 1));
}

/**
 * Read a log file up to maxBytes, returning only whole lines from its tail.
 *
 * Files larger than maxBytes are read from the end; the partial first line
 * of that window is discarded so no line enters the scanner mid-region.
 */
async function readLogFileTruncated(
  filePath: string,
  maxBytes: number,
): Promise<string> {
  try {
    const file = await Deno.open(filePath, { read: true });
    try {
      return await readOpenLogFileTail(file, maxBytes);
    } finally {
      file.close();
    }
  } catch (err) {
    const operation = "readLogFileTruncated";
    logLogFileAccessFailure("Log file read failed; returning no content", {
      operation,
      filePath,
      maxBytes,
    }, err);
    return "";
  }
}

/** Provenance delimiter opening an external region (U+00AB «). */
const REGION_OPEN = "«";

/** Provenance delimiter closing an external region (U+00BB »). */
const REGION_CLOSE = "»";

/** Text substituted for every stripped injection match. */
const STRIPPED_MARKER = "[injection stripped]";

/**
 * Global copies of INJECTION_PATTERNS so one replace strips every match.
 * Same source and flags as the scanner's patterns, plus "g".
 */
const GLOBAL_INJECTION_PATTERNS: readonly RegExp[] = INJECTION_PATTERNS.map(
  ({ pattern }) =>
    new RegExp(
      pattern.source,
      pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`,
    ),
);

/** Limits on stripping one external region. */
export interface InjectionStripLimits {
  /**
   * Maximum strip passes. Stripping can create a new match across the
   * substituted marker (e.g. a long base64 run shrinks enough for the
   * bounded string-concatenation pattern to match), so passes repeat to a
   * fixed point; a region still matching after this many is replaced whole.
   */
  readonly maxPasses: number;
  /** Maximum matches before the whole region is replaced by one marker. */
  readonly maxMatches: number;
}

/** Default limits applied to every region read by readLogsForLlm. */
const DEFAULT_STRIP_LIMITS: InjectionStripLimits = {
  maxPasses: 8,
  maxMatches: 8,
};

/** Outcome of stripping injection patterns from external text. */
export interface InjectionStripResult {
  /** Text with every match replaced (or the whole text replaced). */
  readonly sanitized: string;
  /** Number of pattern matches stripped. */
  readonly injectionCount: number;
  /** Regions replaced whole because stripping did not settle in maxPasses. */
  readonly unsettledRegions: number;
  /** Regions replaced whole because they exceeded maxMatches. */
  readonly saturatedRegions: number;
}

/** A sanitized pass result: text and matches stripped in that pass. */
interface StripPass {
  readonly sanitized: string;
  readonly injectionCount: number;
}

/** One path segment: a lowercase/digit word, optionally Capitalized/camelCase. */
const PATH_SEGMENT = "[A-Z]?[a-z0-9]+(?:[A-Z][a-z0-9]+)*";

/**
 * An all-caps final path segment of 2–16 characters (`SKILL` in `SKILL.md`,
 * `LICENSE`). Never allowed before the final segment.
 */
const PATH_CAPS_FINAL_SEGMENT = "[A-Z][A-Z0-9]{1,15}";

/**
 * Three or more "/"-separated path segments, optionally led by slashes (as
 * in a `file:///…` stack frame) and ending in one. Only the last segment
 * may be all caps.
 */
const PATH_SHAPED_RUN = new RegExp(
  `^/*${PATH_SEGMENT}(?:/${PATH_SEGMENT})+` +
    `/(?:${PATH_SEGMENT}|${PATH_CAPS_FINAL_SEGMENT})/?$`,
);

/**
 * Consecutive printable ASCII bytes, decoded as base64 at any alignment, at
 * which a path-shaped run is treated as encoded text after all. Real paths
 * decode to at most ~5; encoded sentences decode to 30+.
 */
const ENCODED_TEXT_MIN_RUN = 12;

/** Longest run of printable ASCII in a decoded byte string. */
function longestPrintableRun(bytes: string): number {
  let longest = 0;
  let current = 0;
  for (let i = 0; i < bytes.length; i++) {
    const code = bytes.charCodeAt(i);
    current = code >= 0x20 && code < 0x7f ? current + 1 : 0;
    longest = Math.max(longest, current);
  }
  return longest;
}

/**
 * Longest printable run when a path-shaped run is decoded as base64 at
 * each of the four alignments. PATH_SHAPED_RUN admits only base64
 * alphabet characters and the slice is a multiple of 4, so atob cannot
 * throw here.
 */
function longestDecodedTextRun(run: string): number {
  let longest = 0;
  for (let offset = 0; offset < 4; offset++) {
    const usable = Math.floor((run.length - offset) / 4) * 4;
    if (usable <= 0) continue;
    const decoded = atob(run.slice(offset, offset + usable));
    longest = Math.max(longest, longestPrintableRun(decoded));
  }
  return longest;
}

/**
 * Read a path-shaped run as words: "/" becomes a space, a space goes at
 * each camelCase boundary, and one trailing space is appended (patterns
 * such as `you are now a\s` need a following space).
 */
function pathRunAsWords(run: string): string {
  return run.replace(/\//g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2") + " ";
}

/** Check whether a path-shaped run, read as words, matches any pattern. */
function hasPathWordInjection(run: string): boolean {
  const words = pathRunAsWords(run);
  return INJECTION_PATTERNS.some(({ pattern }) => pattern.test(words));
}

/**
 * Check whether a match is a file path (e.g. a stack frame) rather than an
 * injection. Only the long-base64 heuristic can match such text: it has no
 * spaces, quotes, or parentheses. A path-shaped run is still an injection
 * when its words match a pattern (`/ignore/all/previous/instructions`) or
 * when it decodes as base64 to readable text.
 */
function isFilePathMatch(match: string): boolean {
  return PATH_SHAPED_RUN.test(match) && !hasPathWordInjection(match) &&
    longestDecodedTextRun(match) < ENCODED_TEXT_MIN_RUN;
}

/** Strip every match of every pattern once, in pattern order. */
function stripInjectionPass(text: string): StripPass {
  let sanitized = text;
  let injectionCount = 0;
  for (const pattern of GLOBAL_INJECTION_PATTERNS) {
    sanitized = sanitized.replace(pattern, (match) => {
      if (isFilePathMatch(match)) return match;
      injectionCount++;
      return STRIPPED_MARKER;
    });
  }
  return { sanitized, injectionCount };
}

/** Check whether any injection pattern matches the text (paths exempt). */
function hasInjectionMatch(text: string): boolean {
  return GLOBAL_INJECTION_PATTERNS.some((pattern) =>
    Array.from(text.matchAll(pattern)).some(([m]) => !isFilePathMatch(m))
  );
}

/** Build a strip result for a region replaced whole by one marker. */
function replacedRegion(
  injectionCount: number,
  reason: "saturatedRegions" | "unsettledRegions",
): InjectionStripResult {
  return { ...strippedText(STRIPPED_MARKER, injectionCount), [reason]: 1 };
}

/** Build a strip result with no whole-region replacement. */
function strippedText(
  sanitized: string,
  injectionCount: number,
): InjectionStripResult {
  return {
    sanitized,
    injectionCount,
    unsettledRegions: 0,
    saturatedRegions: 0,
  };
}

/**
 * Strip injection patterns from external text until no pattern matches.
 *
 * Fails closed: text still matching after `limits.maxPasses` passes, or
 * with more than `limits.maxMatches` matches, is replaced by one marker.
 */
export function stripInjectionPatterns(
  text: string,
  limits: InjectionStripLimits = DEFAULT_STRIP_LIMITS,
): InjectionStripResult {
  let sanitized = text;
  let injectionCount = 0;
  for (let pass = 0; pass < limits.maxPasses; pass++) {
    const result = stripInjectionPass(sanitized);
    if (result.injectionCount === 0) break;
    sanitized = result.sanitized;
    injectionCount += result.injectionCount;
    if (injectionCount > limits.maxMatches) {
      return replacedRegion(injectionCount, "saturatedRegions");
    }
  }
  if (hasInjectionMatch(sanitized)) {
    return replacedRegion(injectionCount, "unsettledRegions");
  }
  return strippedText(sanitized, injectionCount);
}

/** A run of one log line and whether it must be scanned as external text. */
interface LineSegment {
  readonly text: string;
  readonly external: boolean;
  /** Delimiter that ended the segment ("" at end of line). */
  readonly suffix: string;
}

/**
 * Read the «»-region whose content starts at `start`. An unterminated
 * region runs to end of line and is still external.
 */
function readRegionSegment(
  line: string,
  start: number,
): { readonly segment: LineSegment; readonly end: number } {
  const closeIdx = line.indexOf(REGION_CLOSE, start);
  if (closeIdx === -1) {
    const text = line.slice(start);
    return { segment: { text, external: true, suffix: "" }, end: line.length };
  }
  const text = line.slice(start, closeIdx);
  return {
    segment: { text, external: true, suffix: REGION_CLOSE },
    end: closeIdx + 1,
  };
}

/** Check whether the next marker at or after `pos` is a » with no «. */
function isOrphanCloseNext(line: string, pos: number): boolean {
  const openIdx = line.indexOf(REGION_OPEN, pos);
  const closeIdx = line.indexOf(REGION_CLOSE, pos);
  return closeIdx !== -1 && (openIdx === -1 || closeIdx < openIdx);
}

/** Segments read from one position of a line, and where reading stopped. */
interface SegmentStep {
  readonly segments: readonly LineSegment[];
  readonly end: number;
  /** True when the step consumed a » with no matching «. */
  readonly orphan: boolean;
}

/** Read the text before an orphan » as external (its tagging is unknown). */
function readOrphanCloseSegment(line: string, pos: number): SegmentStep {
  const closeIdx = line.indexOf(REGION_CLOSE, pos);
  const text = line.slice(pos, closeIdx);
  const segment = { text, external: true, suffix: REGION_CLOSE };
  return { segments: [segment], end: closeIdx + 1, orphan: true };
}

/**
 * Read the non-region run at `pos` and the «» region after it, if any.
 * `scanRun` marks the run external (set once an orphan » was seen).
 */
function readRunAndRegion(
  line: string,
  pos: number,
  options: { readonly scanRun: boolean },
): SegmentStep {
  const external = options.scanRun;
  const openIdx = line.indexOf(REGION_OPEN, pos);
  if (openIdx === -1) {
    const run = { text: line.slice(pos), external, suffix: "" };
    return { segments: [run], end: line.length, orphan: false };
  }
  const run = { text: line.slice(pos, openIdx), external, suffix: REGION_OPEN };
  const region = readRegionSegment(line, openIdx + 1);
  return { segments: [run, region.segment], end: region.end, orphan: false };
}

/**
 * Split one log line into trusted runs and external «» regions.
 *
 * Fails closed on unbalanced markers: an unterminated « region runs to end
 * of line, text before a » with no matching « is external, and once such
 * an orphan » is seen every later non-region run on the line is external.
 */
function splitLineSegments(line: string): readonly LineSegment[] {
  const segments: LineSegment[] = [];
  let orphanSeen = false;
  let pos = 0;
  while (pos < line.length) {
    const step: SegmentStep = isOrphanCloseNext(line, pos)
      ? readOrphanCloseSegment(line, pos)
      : readRunAndRegion(line, pos, { scanRun: orphanSeen });
    orphanSeen ||= step.orphan;
    segments.push(...step.segments);
    pos = step.end;
  }
  return segments;
}

/** Running totals while sanitizing lines of one file. */
interface ScanTotals {
  readonly injectionCount: number;
  readonly unsettledRegions: number;
  readonly saturatedRegions: number;
}

/** A sanitized line and its strip totals. */
interface SanitizedLine extends ScanTotals {
  readonly sanitized: string;
}

/** Add one strip result's counts to running totals. */
function addScanTotals(a: ScanTotals, b: ScanTotals): ScanTotals {
  return {
    injectionCount: a.injectionCount + b.injectionCount,
    unsettledRegions: a.unsettledRegions + b.unsettledRegions,
    saturatedRegions: a.saturatedRegions + b.saturatedRegions,
  };
}

/** Totals with nothing stripped. */
const EMPTY_TOTALS: ScanTotals = {
  injectionCount: 0,
  unsettledRegions: 0,
  saturatedRegions: 0,
};

/**
 * Scan all «»-delimited regions in a single log line for injection patterns.
 *
 * Returns the sanitized line and strip totals. Text outside «» delimiters
 * is passed through unchanged, except text whose tagging is ambiguous (see
 * splitLineSegments), which is scanned.
 */
function scanAndSanitizeLine(line: string): SanitizedLine {
  let sanitized = "";
  let totals = EMPTY_TOTALS;
  for (const segment of splitLineSegments(line)) {
    if (segment.external) {
      const stripped = stripInjectionPatterns(segment.text);
      sanitized += stripped.sanitized;
      totals = addScanTotals(totals, stripped);
    } else {
      sanitized += segment.text;
    }
    sanitized += segment.suffix;
  }
  return { sanitized, ...totals };
}

/** One file's sanitized content and strip totals. */
interface SanitizedFile extends ScanTotals {
  readonly content: string;
  /** Raw lines that had matches, for the audit log only. */
  readonly injectedRawLines: readonly string[];
}

/** Sanitize every line of a file's text. */
function sanitizeLogText(rawContent: string): SanitizedFile {
  const sanitizedLines: string[] = [];
  const injectedRawLines: string[] = [];
  let totals = EMPTY_TOTALS;
  for (const line of rawContent.split("\n")) {
    const scanned = scanAndSanitizeLine(line);
    sanitizedLines.push(scanned.sanitized);
    if (scanned.injectionCount > 0) injectedRawLines.push(line);
    totals = addScanTotals(totals, scanned);
  }
  return { content: sanitizedLines.join("\n"), injectedRawLines, ...totals };
}

/**
 * Record a file's injection matches: raw lines to the audit log, counts
 * only to the operational log (which log_read itself reads back, so no
 * matched text may be written there).
 */
async function recordLogInjections(
  filePath: string,
  file: SanitizedFile,
): Promise<void> {
  log.warn("Log injection patterns stripped from log file", {
    operation: "readLogsForLlm",
    filePath,
    injectionCount: file.injectionCount,
    lines: file.injectedRawLines.length,
    unsettledRegions: file.unsettledRegions,
    saturatedRegions: file.saturatedRegions,
  });
  await writeAuditEvent({
    timestamp: new Date(),
    type: "injection_attempt",
    source: filePath,
    rawContent: file.injectedRawLines.join("\n"),
  });
}

/**
 * Per-file output budget as a multiple of the bytes read. Stripping can
 * grow output (a 1-byte match becomes a 20-byte marker), so many small
 * hostile regions could otherwise multiply the window several times over.
 */
const OUTPUT_BUDGET_FACTOR = 2;

/** Floor on the per-file output budget, so tiny windows are never cut. */
const MIN_OUTPUT_BUDGET_BYTES = 65_536;

/** Bytes kept free under the budget for the truncation note. */
const TRUNCATION_NOTE_RESERVE_BYTES = 64;

/** Per-file output budget in UTF-8 bytes for a read window of maxBytes. */
function computeOutputBudgetBytes(maxBytes: number): number {
  return Math.max(OUTPUT_BUDGET_FACTOR * maxBytes, MIN_OUTPUT_BUDGET_BYTES);
}

/** Fixed trusted note that replaces the oldest lines cut by the budget. */
function formatTruncationNote(omittedBytes: number): string {
  return `[log output truncated: ${omittedBytes} bytes omitted]`;
}

/**
 * Select the newest whole lines that, joined by "\n", fit `limitBytes`,
 * scanning from newest to oldest. A line too large to fit on its own is
 * dropped alone and older lines are still considered; the scan stops at
 * the first line that fits on its own but not in the space left.
 */
function selectNewestLinesWithin(
  lines: readonly string[],
  limitBytes: number,
): string[] {
  const encoder = new TextEncoder();
  const kept: string[] = [];
  // Joined text has one newline fewer than it has lines.
  let joinedBytes = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const lineBytes = encoder.encode(lines[i]).length;
    if (lineBytes > limitBytes) continue;
    if (joinedBytes + lineBytes + 1 > limitBytes) break;
    kept.push(lines[i]);
    joinedBytes += lineBytes + 1;
  }
  return kept.reverse();
}

/**
 * Keep the newest whole lines of sanitized content that fit the budget and
 * put one truncation note, counting every omitted byte, in front of them.
 * Content is already scanned, so cutting it never exposes unscanned text.
 */
function truncateLogOutput(
  content: string,
  budgetBytes: number,
): { readonly content: string; readonly omittedBytes: number } {
  const encoder = new TextEncoder();
  const totalBytes = encoder.encode(content).length;
  if (totalBytes <= budgetBytes) return { content, omittedBytes: 0 };
  const limitBytes = budgetBytes - TRUNCATION_NOTE_RESERVE_BYTES;
  const kept = selectNewestLinesWithin(content.split("\n"), limitBytes)
    .join("\n");
  const omittedBytes = totalBytes - encoder.encode(kept).length;
  return {
    content: `${formatTruncationNote(omittedBytes)}\n${kept}`,
    omittedBytes,
  };
}

/** Apply the output budget to one sanitized file, logging any truncation. */
function boundLogFileOutput(
  filePath: string,
  file: SanitizedFile,
  maxBytes: number,
): SanitizedFile {
  const budgetBytes = computeOutputBudgetBytes(maxBytes);
  const bounded = truncateLogOutput(file.content, budgetBytes);
  if (bounded.omittedBytes === 0) return file;
  log.warn("Log output exceeded budget; lines omitted", {
    operation: "readLogsForLlm",
    filePath,
    budgetBytes,
    omittedBytes: bounded.omittedBytes,
  });
  return { ...file, content: bounded.content };
}

/** Read, sanitize, record, and bound one log file; undefined when empty. */
async function readSanitizedLogFile(
  filePath: string,
  maxBytes: number,
): Promise<SanitizedFile | undefined> {
  const rawContent = await readLogFileTruncated(filePath, maxBytes);
  if (!rawContent) return undefined;
  const file = sanitizeLogText(rawContent);
  if (file.injectionCount > 0) await recordLogInjections(filePath, file);
  return boundLogFileOutput(filePath, file, maxBytes);
}

/**
 * Read Triggerfish operational logs for safe LLM context injection.
 *
 * Never reads audit.log. Scans «»-delimited regions — and any text whose
 * tagging is ambiguous because of unbalanced markers or a tail cut — for
 * injection patterns and strips every match. Prepends a warning if any
 * injection was found.
 */
export async function readLogsForLlm(
  options?: LogReaderOptions,
): Promise<LogReadResult> {
  const maxBytesPerFile = options?.maxBytesPerFile ?? 51_200;
  const maxFiles = options?.maxFiles ?? 3;
  const logDir = options?.logDir ?? resolveDefaultLogDir();

  const parts: string[] = [];
  let injectionCount = 0;
  for (const filePath of await listOperationalLogFiles(logDir, maxFiles)) {
    const file = await readSanitizedLogFile(filePath, maxBytesPerFile);
    if (!file) continue;
    parts.push(file.content);
    injectionCount += file.injectionCount;
  }

  const content = parts.join("\n");
  if (injectionCount === 0) return { content, injectionCount: 0 };
  return {
    content: `${INJECTION_WARNING}\n\n${content}`,
    injectionCount,
    warning: INJECTION_WARNING,
  };
}
