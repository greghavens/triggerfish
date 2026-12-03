/**
 * Centralized constants for the security module.
 *
 * Referenced by path_classification.ts, tool_floors.ts, and the orchestrator
 * wiring layer. No magic strings in logic — all hardcoded security values
 * live here.
 *
 * @module
 */

import { BROWSER_PAGE_COMMANDS } from "./browser_page_commands.ts";
import type { ClassificationLevel } from "../types/classification.ts";

/** Tools that load or scan local plugin code as an operator. */
export const OWNER_PLUGIN_TOOLS: ReadonlySet<string> = new Set([
  "plugin_install",
  "plugin_reload",
  "plugin_scan",
]);

/** Classification directory names used in workspace partitioning. */
export const CLASSIFICATION_DIRS: Readonly<
  Record<Exclude<ClassificationLevel, "PUBLIC">, string>
> = {
  INTERNAL: "internal",
  CONFIDENTIAL: "confidential",
  RESTRICTED: "restricted",
} as const;

/** Workspace subdirectory names created under each classification directory. */
export const WORKSPACE_SUBDIRS = [
  "scratch",
  "integrations",
  "skills",
] as const;

const CUSTOM_TOOL_REGISTRY_FILES = [
  "custom-tools.db",
  "custom-tools.db-journal",
  "custom-tools.db-wal",
  "custom-tools.db-shm",
] as const;

/** Basename patterns that are always RESTRICTED regardless of location. */
export const PROTECTED_BASENAMES: readonly string[] = [
  ...CUSTOM_TOOL_REGISTRY_FILES,
  "triggerfish.yaml",
  "SPINE.md",
  "TRIGGER.md",
] as const;

/** Directory path suffixes (relative to home) that are always RESTRICTED. */
export const PROTECTED_DIR_PATTERNS: readonly string[] = [
  ".triggerfish",
] as const;

/** Filesystem tools grouped by operation type. */
export const FILESYSTEM_READ_TOOLS: ReadonlySet<string> = new Set([
  "read_file",
  "list_directory",
  "search_files",
  "glob_files",
  "explore",
]);

/** Filesystem write tools. */
export const FILESYSTEM_WRITE_TOOLS: ReadonlySet<string> = new Set([
  "write_file",
  "edit_file",
]);

/** Tools that access a URL (read operation — fetching content). */
export const URL_READ_TOOLS: ReadonlySet<string> = new Set([
  ...Object.entries(BROWSER_PAGE_COMMANDS).filter(([, kind]) => kind === "read")
    .map(([name]) => name),
  "web_fetch",
  "browser_navigate",
]);

/** Tools that submit data to a URL (write operation — posting/typing into forms). */
export const URL_WRITE_TOOLS: ReadonlySet<string> = new Set([
  ...Object.entries(BROWSER_PAGE_COMMANDS).filter(([, kind]) =>
    kind === "write"
  ).map(([name]) => name),
  "browser_type",
]);

/**
 * Tools with hardcoded classification floors (non-overridable minimums).
 *
 * Browser tools (read-only and interactive) have no floor — the existing
 * resource-write-down check already prevents a higher-tainted session from
 * submitting data to a lower-classified domain. A floor would create an
 * impossible situation in owner sessions: escalating to INTERNAL to satisfy
 * the floor would immediately trigger write-down against a PUBLIC domain,
 * making browser interaction on public websites impossible. The browser
 * profile watermark system (src/browser/watermark.ts) separately prevents
 * a lower-tainted session from reusing a profile used at a higher level.
 *
 * claude_* exec tools require INTERNAL (spawning sub-agents).
 * ssh_* tools require INTERNAL (accessing remote systems with credentials).
 */
export const HARDCODED_TOOL_FLOORS: ReadonlyMap<string, ClassificationLevel> =
  new Map<string, ClassificationLevel>([
    // claude_* exec tools require INTERNAL (spawning sub-agents)
    ["claude_session", "INTERNAL"],
    ["claude_output", "INTERNAL"],
    // SSH tools require INTERNAL (remote system access with secret-store credentials)
    ["ssh_execute", "INTERNAL"],
    ["ssh_session_open", "INTERNAL"],
    ["ssh_session_write", "INTERNAL"],
    ["ssh_session_read", "INTERNAL"],
    ["ssh_session_close", "INTERNAL"],
    // config_manage modifies security config (tool floors, classifications) — RESTRICTED
    ["config_manage", "RESTRICTED"],
    // daemon_manage restarts the daemon — RESTRICTED
    ["daemon_manage", "RESTRICTED"],
    // plugin management dynamically imports & executes code in-process — RESTRICTED
    ["plugin_install", "RESTRICTED"],
    ["plugin_reload", "RESTRICTED"],
    ["plugin_scan", "RESTRICTED"],
    // log_read exposes daemon logs (session metadata, channel IDs) — INTERNAL
    ["log_read", "INTERNAL"],
    // healthcheck reveals system internals (providers, storage, config) — INTERNAL
    ["healthcheck", "INTERNAL"],
  ]);

/**
 * Basenames the agent may never write to via filesystem tools.
 *
 * TRIGGER.md is write-protected because the trigger session reads it
 * starting at PUBLIC taint. Allowing a classified session to write to
 * it would be a write-down (RESTRICTED data flowing to PUBLIC).
 * Trigger instructions are managed via the `trigger_manage` tool instead.
 */
export const WRITE_PROTECTED_BASENAMES: ReadonlySet<string> = new Set([
  ...CUSTOM_TOOL_REGISTRY_FILES,
  "TRIGGER.md",
]);

/**
 * Memory key for agent-managed trigger instructions.
 *
 * Shared between the `trigger_manage` tool (writes) and the scheduler
 * trigger runner (reads). Lives in core/ so both `gateway/` and
 * `scheduler/` can import it without violating layer rules.
 */
export const TRIGGER_INSTRUCTIONS_MEMORY_KEY = "trigger:instructions";

/** Default classification for unmapped filesystem paths. */
export const DEFAULT_PATH_CLASSIFICATION: ClassificationLevel = "CONFIDENTIAL";
