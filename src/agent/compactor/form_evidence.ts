/** @module agent/compactor/form_evidence */

import type { HistoryEntry } from "../orchestrator/orchestrator_types.ts";
import { extractText } from "../../core/image/content.ts";

export function isFormInput(name: string) {
  return name === "browser_type" || name === "browser_select";
}

/** Remove known form values even when another action, the request or the draft repeats them. */
export function formEvidenceRedactor(history: readonly HistoryEntry[]) {
  const values = new Set<string>();
  let length = 0;
  function add(value: unknown) {
    if (typeof value === "string" && value && !values.has(value)) {
      values.add(value);
      length += value.length;
    }
  }
  for (const entry of history) {
    const typed = extractText(entry.content).match(
      /^\s*(?:type|enter|select)\s+["“]([^"”]+)["”]\s+(?:in(?:to)?|from)\s+/i,
    );
    if (typed) add(typed[1]);
    for (const call of entry.tool_calls ?? []) {
      const fn = (call as { function?: { name?: string; arguments?: string } })
        ?.function;
      if (!fn?.name || !isFormInput(fn.name) || !fn.arguments) continue;
      try {
        const args = JSON.parse(fn.arguments);
        add(args?.text);
        add(args?.value);
      } catch {
        // The entire action input is independently omitted from the projection.
      }
    }
    if (values.size > 256 || length > 512 * 1024) {
      return (_text: string) => "[form evidence redacted]";
    }
  }
  const longestFirst = [...values].sort((a, b) => b.length - a.length);
  return (text: string) => {
    for (const value of longestFirst) {
      text = text.replaceAll(value, "[redacted]");
    }
    return text;
  };
}
