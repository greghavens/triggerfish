/** A leading command word, excluding ordinary filesystem paths. */
export function chatCommandName(text: string): string | undefined {
  if (text.trim() === "/") return "/";
  return /^\/[a-z][\w-]*(?=\s|$)/i.exec(text.trim())?.[0];
}
