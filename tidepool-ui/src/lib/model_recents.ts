const storageKey = "triggerfish.modelRecents";

export function recentModelReferences(): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
    return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

export function rememberRecentModel(reference: string): string[] {
  const recents = [reference, ...recentModelReferences().filter((id) => id !== reference)].slice(0, 15);
  try { localStorage.setItem(storageKey, JSON.stringify(recents)); } catch { /* Storage unavailable. */ }
  return recents;
}
