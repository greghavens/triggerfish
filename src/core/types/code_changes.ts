/** Render authorized previews consistently in the desktop and terminal clients. */
export interface CodeChangePreview {
  readonly path: string;
  readonly kind: "text" | "binary" | "mode" | "unchanged" | "unavailable";
  readonly diff?: string;
  readonly beforeBytes?: number;
  readonly afterBytes?: number;
  readonly oldMode?: number;
  readonly newMode?: number;
  readonly truncated?: true;
}

interface CodeChangeReport {
  readonly applied: boolean;
  readonly files: readonly (string | { path: string; action: string })[];
  readonly preview?: readonly CodeChangePreview[];
  readonly conflicted?: readonly { path: string; reason: string }[];
}

export function formatCodeChanges(report: CodeChangeReport): string {
  const conflicts = report.conflicted ?? [];
  const lines = [
    report.applied
      ? "Changes applied."
      : conflicts.length
      ? "Conflicts blocked these changes."
      : "Change preview",
  ];
  for (const file of report.files) {
    lines.push(
      typeof file === "string" ? file : file.action + "  " + file.path,
    );
  }
  for (const conflict of conflicts) {
    lines.push(conflict.path + " — " + conflict.reason);
  }
  for (const file of report.preview ?? []) {
    if (file.diff) lines.push("", file.diff);
    if (file.kind === "binary") {
      lines.push(
        file.path + " (binary, " + (file.beforeBytes ?? 0) + " → " +
          (file.afterBytes ?? 0) + " bytes)",
      );
    }
    if (
      file.oldMode !== undefined && file.newMode !== undefined &&
      file.oldMode !== file.newMode
    ) {
      lines.push(
        file.path + " (mode " + file.oldMode.toString(8) + " → " +
          file.newMode.toString(8) + ")",
      );
    }
    if (file.kind === "unavailable") {
      lines.push("Preview unavailable for " + file.path);
    }
    if (file.truncated) lines.push("Preview shortened for " + file.path);
  }
  return lines.join("\n");
}
