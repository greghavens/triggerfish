/**
 * Represents recorded file changes in conversation history.
 *
 * @module
 */

/** A successful filesystem mutation reported by a built-in chat tool. */
export interface ChatFileChange {
  readonly path: string;
  readonly jailVersion?: string;
  readonly operation: "Wrote" | "Edited";
}

export function recordedFileChange(
  tool: string | undefined,
  result: string | undefined,
): ChatFileChange | undefined {
  if (!result) return;
  const revision = / Jail revision: ([a-f0-9-]{36})\.$/.exec(result);
  if (revision) result = result.slice(0, revision.index);
  result = result.replace(/\. Content is held in memory only; a user Save As is the only route to disk\.$/, "");
  if (tool === "write_file") {
    const match = /^Wrote \d+ bytes to (.+)$/s.exec(result);
    if (match) return { path: match[1], operation: "Wrote" };
  }
  if (tool === "edit_file") {
    const match = /^Edited (.+) \(\d+ bytes written\)$/s.exec(result);
    if (match) return { path: match[1], operation: "Edited", ...(revision && { jailVersion: revision[1] }) };
  }
}
