/** @module core/terminal_tool */

/** Native terminal operations reserved for the interactive owner. */
export const TERMINAL_TOOL_NAMES = [
  "shell_open",
  "shell_send",
  "shell_read",
  "shell_close",
  "shell_list",
] as const;

const names: ReadonlySet<string> = new Set(TERMINAL_TOOL_NAMES);

export function isTerminalTool(name: string): boolean {
  return names.has(name);
}
