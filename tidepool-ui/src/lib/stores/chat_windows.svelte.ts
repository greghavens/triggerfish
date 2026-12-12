import { selectedTab } from "./chat_tabs.js";

/** Durable `{ tabs, selected }` slot, as returned by `tabPersistence`. */
export interface ChatWindowStorage {
  saved(): { tabs: string[]; selected?: string };
  persist(tabs: string[], selected: string | undefined): void;
}

export interface ChatWindowOptions {
  readonly storage: ChatWindowStorage;
  /** Windows shown before the gateway lists anything and kept on every reconcile (Chat: Owner). */
  readonly pinned?: (key: string) => boolean;
  /** Windows that are never written to storage (Chat: jailed chats). */
  readonly transient?: (key: string) => boolean;
  /** Called before the selection moves to another window. */
  readonly onFocusChange?: () => void;
  /** Called after `open` selects a window; `reopening` is true when it had no tab yet. */
  readonly onOpen?: (key: string, opened: { readonly reopening: boolean }) => void;
  /** Called for each non-pinned window kept by `reconcile`, so its conversation can be requested. */
  readonly onRestore?: (key: string) => void;
}

/**
 * Ordered, persisted top-level windows with one selection, shared by Chat and Code.
 * Stored windows return only after `reconcile` confirms the gateway lists them;
 * until then, local opens and closes are merged into the unresolved stored set.
 * Keys are opaque strings (Chat: chat id; Code: `codeSessionKey`, or a transient
 * draft key until a first turn's session exists).
 */
export function createChatWindows(options: ChatWindowOptions) {
  const pinned = options.pinned ?? (() => false);
  const transient = options.transient ?? (() => false);
  let restore: { tabs: string[]; selected?: string } | undefined = options.storage.saved();
  let tabs = $state<string[]>(restore.tabs.filter(pinned));
  let selected = $state<string | undefined>(tabs[0]);
  // The starter was chosen while windows stay open (Code's New); reconciling keeps it shown.
  let starter = false;

  function persist() {
    const visible = tabs.filter(key => !transient(key));
    if (restore) {
      // The gateway may still be listing the stored windows. An explicit local
      // selection wins without discarding the unresolved durable windows.
      restore = { tabs: [...new Set([...restore.tabs, ...visible])], selected };
      options.storage.persist(restore.tabs, restore.selected);
    } else options.storage.persist(visible, selected);
  }

  function open(key: string) {
    const reopening = !tabs.includes(key);
    if (reopening) tabs.push(key);
    if (selected !== key) options.onFocusChange?.();
    selected = key;
    starter = false;
    options.onOpen?.(key, { reopening });
    persist();
  }

  /** Show the starter instead of a window; every window stays open. */
  function selectStarter() {
    if (selected !== undefined) options.onFocusChange?.();
    selected = undefined;
    starter = true;
    persist();
  }

  /**
   * Give a window its lasting key in place, keeping its position and selection
   * (a draft window receiving its saved id). An already open `to` absorbs it.
   */
  function promote(from: string, to: string) {
    const index = tabs.indexOf(from);
    if (index === -1 || from === to) return;
    if (tabs.includes(to)) tabs.splice(index, 1);
    else tabs[index] = to;
    if (restore) restore.tabs = restore.tabs.filter(tab => tab !== from);
    if (selected === from) selected = to;
    persist();
  }

  function close(key: string) {
    const index = tabs.indexOf(key);
    if (index === -1) return;
    tabs.splice(index, 1);
    if (restore) restore.tabs = restore.tabs.filter(tab => tab !== key);
    if (selected === key) {
      options.onFocusChange?.();
      selected = tabs[Math.min(index, tabs.length - 1)];
    }
    persist();
  }

  /** Keep only pinned windows and those `available` accepts, ending stored-window restoration. */
  function reconcile(available: (key: string) => boolean) {
    // Windows never written to storage are still open while the stored set restores.
    const candidates = restore ? [...new Set([...restore.tabs, ...tabs])] : tabs;
    tabs = candidates.filter(key => pinned(key) || available(key));
    selected = starter ? undefined : selectedTab(tabs, restore?.selected ?? selected);
    restore = undefined;
    for (const key of tabs) if (!pinned(key)) options.onRestore?.(key);
    persist();
  }

  return {
    get tabs(): readonly string[] { return tabs; },
    get selected() { return selected; },
    open,
    close,
    selectStarter,
    promote,
    reconcile,
    persist,
  };
}

export type ChatWindows = ReturnType<typeof createChatWindows>;
