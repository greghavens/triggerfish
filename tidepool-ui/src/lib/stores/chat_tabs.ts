/** Browser persistence for the ordered chat tabs and their selection. */
export const OWNER_CHAT = "owner";
const storageKey = "triggerfish.tidepool.chatTabs";
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function isNamedChatId(id: string): boolean {
  return uuid.test(id);
}

export function selectedTab(tabs: readonly string[], candidate: unknown): string | undefined {
  return typeof candidate === "string" && candidate.length > 0 && tabs.includes(candidate) ? candidate : tabs[0];
}

export function savedTabs(): { tabs: string[]; selected?: string } {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey) ?? "null");
    if (Array.isArray(value?.tabs)) {
      const ids = value.tabs.filter((id: unknown) =>
        typeof id === "string" && (id === OWNER_CHAT || isNamedChatId(id))
      );
      const tabs = [...new Set<string>(ids)];
      return { tabs, selected: selectedTab(tabs, value.selected) };
    }
  } catch { /* Storage can be unavailable in a browser profile. */ }
  return { tabs: [OWNER_CHAT], selected: OWNER_CHAT };
}

export function persistTabs(tabs: string[], selected: string | undefined): void {
  try {
    localStorage.setItem(storageKey, JSON.stringify({ tabs, selected: selectedTab(tabs, selected) }));
  } catch { /* In-memory tabs still work. */ }
}
