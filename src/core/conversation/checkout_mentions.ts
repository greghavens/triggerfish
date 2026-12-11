import { isCodingPath } from "../coding_path.ts";
import {
  type CheckoutFileReference,
  parseCheckoutFileReferences,
} from "./checkout_file_references.ts";

export function checkoutMention(
  text: string,
  caret: number,
  continuing = false,
) {
  const token = continuing
    ? /(?:^|\s)@(?:"([^"\r\n]*)|([^\t\r\n@"]*))$/
    : /(?:^|\s)@(?:"([^"\r\n]*)|([^\s@"]*))$/;
  const match = token.exec(
    text.slice(0, caret),
  );
  if (!match) return;
  return {
    start: match.index + match[0].indexOf("@"),
    end: caret,
    query: match[1] ?? match[2],
    quoted: match[1] !== undefined,
  };
}

/** Upper bound of candidates the gateway's mention search returns per request. */
export const checkoutMentionWindow = 50;

/**
 * Suffix that unambiguously extends a partial `@` checkout path, for
 * terminals that can only append ghost text at the caret. `files` is one
 * authorized gateway mention search for `query`. Returns nothing when the
 * search may have been truncated, when any match differs from `query` other
 * than by appending, or when the query already carries a line range. A
 * single match is closed with its quote and a separating space.
 */
export function checkoutMentionCompletion(
  query: string,
  quoted: boolean,
  files: readonly string[],
): string | undefined {
  if (!query || query.includes("#")) return;
  const lower = query.toLowerCase();
  // Substring matches rank first; a fuzzy-only result proves none were cut off.
  if (
    files.length >= checkoutMentionWindow &&
    files.every((path) => path.toLowerCase().includes(lower))
  ) return;
  const matches = [
    ...new Set(
      files.filter((path) =>
        isCodingPath(path) && path.toLowerCase().startsWith(lower)
      ),
    ),
  ];
  if (!matches.length || matches.some((path) => !path.startsWith(query))) {
    return;
  }
  let common = matches[0];
  for (const path of matches) {
    let index = query.length;
    while (index < common.length && common[index] === path[index]) index++;
    common = common.slice(0, index);
  }
  let suffix = common.slice(query.length);
  const stop = suffix.search(quoted ? /["\r\n]/ : /[\s@"]/);
  if (stop >= 0) suffix = suffix.slice(0, stop);
  else if (matches.length === 1) suffix += (quoted ? '"' : "") + " ";
  return suffix.trim() ? suffix : undefined;
}

export function checkoutMentionQuery(query: string) {
  const range = /#L?(\d+)(?:(-)(?:L?(\d+))?)?$/i.exec(query);
  const hash = query.lastIndexOf("#");
  if (hash < 0) return { path: query, complete: true };
  if (!range) {
    return { path: query.slice(0, hash), complete: false };
  }
  return {
    path: query.slice(0, range.index),
    complete: true,
    start: Number(range[1]),
    end: range[2] === "-" && range[3] === undefined
      ? undefined
      : Number(range[3] ?? range[1]),
  };
}

export function checkoutMentionReference(path: string, query: string) {
  const { start, end, complete } = checkoutMentionQuery(query);
  if (!complete) return;
  return parseCheckoutFileReferences([
    { path, ...(start !== undefined && { start, end }) },
  ])[0];
}

export function checkoutMentionReferences(
  text: string,
): CheckoutFileReference[] {
  const references: CheckoutFileReference[] = [];
  for (const match of text.matchAll(/(?:^|\s)@(?:"([^"\r\n]+)"|([^\s@"]+))/g)) {
    const query = match[1] ?? match[2];
    const { path, complete } = checkoutMentionQuery(query);
    if (
      !complete || !isCodingPath(path) ||
      (!path.includes("/") && !path.includes(".") && match[1] === undefined &&
        !query.includes("#"))
    ) continue;
    const reference = checkoutMentionReference(path, query);
    if (reference) references.push(reference);
  }
  return parseCheckoutFileReferences(references);
}

export function matchesCheckoutMention(path: string, query: string) {
  const target = path.toLowerCase();
  let offset = 0;
  for (const character of query.toLowerCase()) {
    const index = target.indexOf(character, offset);
    if (index < 0) return false;
    offset = index + 1;
  }
  return true;
}
