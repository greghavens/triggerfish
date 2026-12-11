/** Code session references are text handles, never transcript attachments. */
export function codeSessionMention(session: string) {
  return "@session:" + session;
}

export function codeSessionMentionIds(text: string) {
  const pattern =
    /(?<![\w/:@-])@session:([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})(?![\w/-])/gi;
  return [
    ...new Set(
      Array.from(text.matchAll(pattern), (match) => match[1].toLowerCase()),
    ),
  ];
}

export function codeSessionTitleRank(title: string, query: string) {
  const normalized = title.toLowerCase();
  const search = query.toLowerCase();
  if (normalized === search) return 0;
  const words = normalized.split(/\s+/).filter(Boolean);
  const prefixes = search.split(/ +/);
  const position = words.findIndex((_, index) =>
    prefixes.every((prefix, offset) =>
      words[index + offset]?.startsWith(prefix)
    )
  );
  if (position < 0) return;
  return position === 0 ? 1 : 2;
}
