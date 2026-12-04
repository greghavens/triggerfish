/** A successful filesystem mutation reported by a built-in chat tool. */
export interface ChatFileChange {
  readonly path: string;
  readonly operation: "Wrote" | "Edited";
}

export function recordedFileChange(
  tool: string | undefined,
  result: string | undefined,
): ChatFileChange | undefined {
  if (!result) return;
  if (tool === "write_file") {
    const match = /^Wrote \d+ bytes to (.+)$/s.exec(result);
    if (match) return { path: match[1], operation: "Wrote" };
  }
  if (tool === "edit_file") {
    const match = /^Edited (.+) \(\d+ bytes written\)$/s.exec(result);
    if (match) return { path: match[1], operation: "Edited" };
  }
}
