/** Browser persistence for ordered top-level tabs and their selection, shared by Chat and Code. */
export const OWNER_CHAT = "owner";
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function isNamedChatId(id: string): boolean {
  return uuid.test(id);
}

export function selectedTab(tabs: readonly string[], candidate: unknown): string | undefined {
  return typeof candidate === "string" && candidate.length > 0 && tabs.includes(candidate) ? candidate : tabs[0];
}

/** One storage slot holding `{ tabs, selected }`; only ids accepted by `valid` are restored. */
export function tabPersistence(storageKey: string, valid: (id: string) => boolean, initial: readonly string[] = []) {
  function saved(): { tabs: string[]; selected?: string } {
    try {
      const value = JSON.parse(localStorage.getItem(storageKey) ?? "null");
      if (Array.isArray(value?.tabs)) {
        const ids = value.tabs.filter((id: unknown) => typeof id === "string" && valid(id));
        const tabs = [...new Set<string>(ids)];
        return { tabs, selected: selectedTab(tabs, value.selected) };
      }
    } catch { /* Storage can be unavailable in a browser profile. */ }
    return { tabs: [...initial], selected: initial[0] };
  }

  function persist(tabs: string[], selected: string | undefined): void {
    try {
      localStorage.setItem(storageKey, JSON.stringify({ tabs, selected: selectedTab(tabs, selected) }));
    } catch { /* In-memory tabs still work. */ }
  }

  return { saved, persist };
}

export const chatTabStorage = tabPersistence("triggerfish.tidepool.chatTabs",
  (id) => id === OWNER_CHAT || isNamedChatId(id), [OWNER_CHAT]);
