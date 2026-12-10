/**
 * Reader for YAML block values: an indented mapping or list on the lines
 * after `name:`, and block scalars (`password: |`) or commented headers.
 *
 * @module
 */

import {
  findLineEnd,
  type PairScanState,
  stickyMatchLength,
  type TextSpan,
} from "./scalar_reader.ts";

/**
 * First line of a YAML block value (`token:\n  value: x`, `token:\n  - x`):
 * a list item or a `key:` after the indentation the separator consumed.
 */
const YAML_BLOCK_START = /(?:- |[A-Za-z_][\w.-]{0,63}:(?:[^\S\n]|$))/my;

/**
 * YAML block scalar indicator after `name: ` (`|`, `>-`, `|2+`) and the
 * spaces after it: the value is the indented lines that follow.
 */
const YAML_SCALAR_INDICATOR = /[|>][1-9+-]{0,2}[^\S\n]*/y;

/** Spaces and tabs at the start of the line beginning at `at`. */
function indentWidth(text: string, at: number): number {
  let end = at;
  while (text[end] === " " || text[end] === "\t") end++;
  return end - at;
}

/**
 * Locate the line holding index `at`: sets `state.lineStart` and
 * `state.lineBreak`. Pairs are visited in text order, so each line is
 * scanned once however many names it holds.
 */
function locateLine(text: string, at: number, state: PairScanState): void {
  if (at >= state.lineStart && at <= state.lineBreak) return;
  state.lineStart = at === 0 ? 0 : text.lastIndexOf("\n", at - 1) + 1;
  const lineBreak = text.indexOf("\n", at);
  state.lineBreak = lineBreak < 0 ? text.length : lineBreak;
}

/**
 * Start of a YAML block value, or undefined when the value is not a block.
 * When the separator ends the name's line (`token:\n  value: x`, at any
 * indentation depth) the block starts on the next line. After a block
 * scalar indicator (`password: |`) or a comment (`token: # note`) that
 * ends the name's line it starts at that header, which is masked with the
 * block (the "comment" may be part of the value: `secret:#x`). A comment
 * alone opens a block only when a `key:` or `- item` line follows; any
 * line indented deeper than the name continues a block scalar.
 */
function findYamlBlockStart(
  text: string,
  match: RegExpExecArray,
  bounds: TextSpan,
  state: PairScanState,
): number | undefined {
  if (match[2].includes("\n")) {
    const first = bounds.start + indentWidth(text, bounds.start);
    const isBlock = stickyMatchLength(YAML_BLOCK_START, text, first) > 0;
    return isBlock ? first : undefined;
  }
  const scalar = stickyMatchLength(YAML_SCALAR_INDICATOR, text, bounds.start);
  const after = bounds.start + scalar;
  if (text[after] !== "#" && text[after] !== "\n") return undefined;
  locateLine(text, after, state);
  if (state.lineBreak >= text.length) return undefined;
  const first = state.lineBreak + 1 + indentWidth(text, state.lineBreak + 1);
  if (first - state.lineBreak - 1 <= indentWidth(text, state.lineStart)) {
    return undefined;
  }
  const opensBlock = scalar > 0 ||
    stickyMatchLength(YAML_BLOCK_START, text, first) > 0;
  return opensBlock ? bounds.start : undefined;
}

/**
 * Span of a YAML block value (`token:\n  value: x\n  other: y`,
 * `password: |\n  line`): from its first line through every following
 * line indented deeper than the line holding the name, or undefined when
 * the value is not a block (see findYamlBlockStart; an indented stack
 * trace is not a block).
 */
export function readYamlBlockSpan(
  text: string,
  match: RegExpExecArray,
  bounds: TextSpan,
  state: PairScanState,
): TextSpan | undefined {
  const first = findYamlBlockStart(text, match, bounds, state);
  if (first === undefined) return undefined;
  if (first >= bounds.end) return bounds.cut ? { ...bounds } : undefined;
  locateLine(text, match.index, state);
  const base = indentWidth(text, state.lineStart);
  let end = findLineEnd(text, first, bounds.end);
  while (end < bounds.end && indentWidth(text, end + 1) > base) {
    end = findLineEnd(text, end + 1, bounds.end);
  }
  if (end === bounds.end && bounds.cut) return { ...bounds };
  return { start: first, end, cut: false };
}
