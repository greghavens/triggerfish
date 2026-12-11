/**
 * Inline tool definitions for filesystem/workspace operations.
 *
 * These are defined inline (not imported from src/tools/) because
 * they are wired directly in the gateway executor, not through a
 * dedicated tool module.
 *
 * Split into two groups:
 * - exec_file: sandboxed filesystem ops (read, write, list, search, edit)
 * - exec_command: run_command (stays in parent process)
 *
 * @module
 */

import type { ToolDefinition } from "../../../core/types/tool.ts";

function buildReadFileDef(): ToolDefinition {
  return {
    name: "read_file",
    description:
      "Read the contents of a file. Paths are resolved relative to your workspace.",
    parameters: {
      path: {
        type: "string",
        description:
          "Workspace-relative path to read, for example reports/notes.txt.",
        required: true,
      },
    },
  };
}

function buildWriteFileDef(): ToolDefinition {
  return {
    name: "write_file",
    description: "Write content to a file at a workspace-relative path.",
    parameters: {
      path: {
        type: "string",
        description: "Relative path in the workspace",
        required: true,
      },
      content: {
        type: "string",
        description: "File content to write",
        required: true,
      },
    },
  };
}

function buildListDirectoryDef(): ToolDefinition {
  return {
    name: "list_directory",
    description:
      "List files and directories. Paths are resolved relative to your workspace.",
    parameters: {
      path: {
        type: "string",
        description:
          "Relative directory to list. Use '.' for the current working directory.",
        required: true,
      },
    },
  };
}

function buildRunCommandDef(): ToolDefinition {
  return {
    name: "run_command",
    description:
      "Run a shell command in the active workspace. Use paths relative to the command's working directory.",
    parameters: {
      command: {
        type: "string",
        description: "Shell command to execute, for example 'cat notes.txt'.",
        required: true,
      },
      cwd: {
        type: "string",
        description:
          "Working directory for this command. Use '.' for the workspace root or a relative subdirectory such as 'reports'. If omitted, use the current working directory.",
      },
    },
  };
}

function buildSearchFilesDef(): ToolDefinition {
  return {
    name: "search_files",
    description:
      "Search for files matching a glob pattern, or search file contents with grep. Paths outside your workspace are not accessible.",
    parameters: {
      path: {
        type: "string",
        description: "Directory to search in",
        required: true,
      },
      pattern: {
        type: "string",
        description:
          "Glob pattern for file names, or text/regex to search within files",
        required: true,
      },
      content_search: {
        type: "boolean",
        description: "If true, search file contents instead of file names",
        required: false,
      },
      output_mode: {
        type: "string",
        description:
          "Content result format. Supply an exact file, or set recursive for authorized directory results.",
        enum: ["files_with_matches", "content", "count"],
      },
      recursive: {
        type: "boolean",
        description:
          "Search authorized files beneath a canonical workspace directory.",
      },
      limit: {
        type: "number",
        description: "Maximum results per recursive page (1–100, default 100).",
      },
      offset: {
        type: "number",
        description: "Resume a recursive page at the returned nextOffset.",
      },
      file_glob: {
        type: "string",
        description: "Limit content search to matching file names.",
      },
      file_type: {
        type: "string",
        description:
          "Filter recursive content search by file type, such as python or ts, or by extension.",
      },
      ignore_case: {
        type: "boolean",
        description: "Match content without regard to case.",
      },
      multiline: {
        type: "boolean",
        description:
          "Match across physical lines with RE2, for files up to 512 KiB.",
      },
      line_numbers: {
        type: "boolean",
        description:
          "Include line numbers in content output. Defaults to true.",
      },
      before: {
        type: "number",
        description: "Lines before each content match (0–20).",
      },
      after: {
        type: "number",
        description: "Lines after each content match (0–20).",
      },
      context: {
        type: "number",
        description: "Include up to 20 surrounding lines in content output.",
      },
    },
  };
}

function buildGlobFilesDef(): ToolDefinition {
  return {
    name: "glob_files",
    description:
      "Find authorized workspace files by a relative path pattern. Supports *, ?, character classes like [a-z], and ** as a complete path segment. Returns workspace-relative paths newest first. Hidden segments require an explicit dot.",
    parameters: {
      path: {
        type: "string",
        description: "Workspace directory to search. Use '.' for the root.",
        required: true,
      },
      pattern: {
        type: "string",
        description: "Path pattern relative to the searched directory.",
        required: true,
      },
      limit: {
        type: "number",
        description: "Maximum matches, from 1 to 100. Defaults to 50.",
      },
    },
  };
}

function buildEditFileDef(): ToolDefinition {
  return {
    name: "edit_file",
    description:
      "Apply one unique replacement or a sequence of replacements to one file. The file is written only after every replacement can be applied.",
    parameters: {
      path: {
        type: "string",
        description:
          "Workspace-relative path to edit, for example reports/notes.txt.",
        required: true,
      },
      old_text: {
        type: "string",
        description:
          "Exact text for a single replacement. Do not combine with edits.",
        required: false,
      },
      new_text: {
        type: "string",
        description: "Replacement text for a single edit.",
        required: false,
      },
      edits: {
        type: "array",
        description:
          "Ordered replacements, each with old_text and new_text. Do not combine with the single-edit fields.",
        required: false,
        items: {
          type: "object",
          properties: {
            old_text: { type: "string" },
            new_text: { type: "string" },
          },
        },
      },
    },
  };
}

/**
 * The Code checkout form of edit_file: the same tool also accepts one
 * multi-file patch in the pinned `*** Begin Patch` grammar. Only the coding
 * runtime, which journals and applies it through the checkout snapshot
 * writer, advertises this form; the workspace edit_file is unchanged.
 */
export function withEditFilePatchText(edit: ToolDefinition): ToolDefinition {
  return {
    ...edit,
    description: edit.description +
      " Alternatively supply patch alone to add, update, delete, or move several repository files in one all-or-nothing change.",
    parameters: {
      ...edit.parameters,
      path: {
        type: "string",
        description:
          "Repository path to edit, for example repo/src/main.ts. Required unless patch is supplied.",
        required: false,
      },
      patch: {
        type: "string",
        description:
          "Multi-file edit inside `*** Begin Patch` ... `*** End Patch`. Start each operation with `*** Add File: repo/<path>` (every content line prefixed with `+`), `*** Delete File: repo/<path>`, or `*** Update File: repo/<path>` (optional `*** Move to: repo/<path>`, then `@@ [context]` hunks with space/`-`/`+` line prefixes). Do not combine with path or replacement fields.",
        required: false,
      },
    },
  };
}

/** Sandboxed filesystem tools: read_file, write_file, list_directory, search_files, edit_file. */
export function buildExecFileDefinitions(): readonly ToolDefinition[] {
  return [
    buildReadFileDef(),
    buildWriteFileDef(),
    buildListDirectoryDef(),
    buildSearchFilesDef(),
    buildGlobFilesDef(),
    buildEditFileDef(),
  ];
}

function buildNetworkScanDef(): ToolDefinition {
  return {
    name: "nmap_scan",
    description:
      "Scan one authorized host for open TCP ports and lightweight service hints. Uses nmap when it is installed and a bounded TCP connect scan otherwise.",
    parameters: {
      target: {
        type: "string",
        description: "Hostname, IP address, or URL to scan",
        required: true,
      },
      ports: {
        type: "string",
        description:
          "Port list such as 22,80,443 or 1-1024, or top for common service ports (default top)",
      },
      service_detection: {
        type: "boolean",
        description: "Ask nmap for light service and version detection",
      },
      timeout_ms: {
        type: "integer",
        description:
          "Per-scan timeout in milliseconds (100–60000, default 10000)",
      },
    },
  };
}

/** Command execution tools: run_command (stays in parent process). */
export function buildExecCommandDefinitions(): readonly ToolDefinition[] {
  return [buildRunCommandDef(), buildNetworkScanDef()];
}

/**
 * All exec tools combined (backward compat).
 *
 * Equivalent to `[...buildExecFileDefinitions(), ...buildExecCommandDefinitions()]`.
 */
export function buildExecInlineDefinitions(): readonly ToolDefinition[] {
  return [...buildExecFileDefinitions(), ...buildExecCommandDefinitions()];
}

/** @deprecated Use buildExecFileDefinitions instead */
export const getExecFileDefinitions = buildExecFileDefinitions;

/** @deprecated Use buildExecCommandDefinitions instead */
export const getExecCommandDefinitions = buildExecCommandDefinitions;

/** @deprecated Use buildExecInlineDefinitions instead */
export const getExecInlineDefinitions = buildExecInlineDefinitions;
