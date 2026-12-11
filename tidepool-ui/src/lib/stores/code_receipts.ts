/** The browser retains recovery IDs only. The gateway owns turn receipts and transcripts. */
export interface CodeReceiptScope {
  project: string;
  worktree: string;
  session?: string;
  requestId: string;
}

const prefix = "triggerfish.tidepool.codeTurn.";
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const checkoutId = /^[a-z0-9][a-z0-9-]{0,63}$/i;

const locationKey = "triggerfish.tidepool.codeLocation";

export interface CodeReopenLocation {
  project: string;
  worktree: string;
  session?: string;
  requestId?: string;
}

export function savedCodeLocation(): CodeReopenLocation | undefined {
  try {
    const location = JSON.parse(localStorage.getItem(locationKey) ?? "null") as Partial<CodeReopenLocation> | null;
    if (!location || typeof location.project !== "string" || !checkoutId.test(location.project) ||
      typeof location.worktree !== "string" || !checkoutId.test(location.worktree) ||
      (location.session !== undefined && (typeof location.session !== "string" || !uuid.test(location.session))) ||
      (location.requestId !== undefined && (typeof location.requestId !== "string" || !uuid.test(location.requestId))) ||
      (!location.session && !location.requestId)) return;
    return { project: location.project, worktree: location.worktree, session: location.session, requestId: location.requestId };
  } catch { /* Recovery still works in memory if browser storage is unavailable. */ }
}

/** Persist only a locator. Reopening always requires a fresh authorized gateway response. */
export function rememberCodeLocation(location?: CodeReopenLocation): void {
  try {
    if (location) localStorage.setItem(locationKey, JSON.stringify(location));
    else localStorage.removeItem(locationKey);
  } catch { /* Continue with the current in-memory location. */ }
}

export function savedCodeReceipts(): CodeReceiptScope[] {
  const scopes: CodeReceiptScope[] = [];
  try {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(prefix)) continue;
      const requestId = key.slice(prefix.length);
      if (!uuid.test(requestId)) continue;
      const stored: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
      if (!stored || typeof stored !== "object") continue;
      const { project, worktree, session } = stored as Partial<CodeReceiptScope>;
      if (typeof project !== "string" || !checkoutId.test(project) ||
        typeof worktree !== "string" || !checkoutId.test(worktree) ||
        (session !== undefined && (typeof session !== "string" || !uuid.test(session)))) continue;
      scopes.push({ project, worktree, session, requestId });
    }
  } catch { /* Recovery still works in memory if browser storage is unavailable. */ }
  return scopes;
}

export function saveCodeReceipt({ project, worktree, session, requestId }: CodeReceiptScope): void {
  try {
    localStorage.setItem(prefix + requestId, JSON.stringify({ project, worktree, session }));
  } catch { /* Keep the active scope in memory. */ }
}

export function forgetCodeReceipt(requestId: string): void {
  try {
    localStorage.removeItem(prefix + requestId);
  } catch { /* The stored ID can be checked again without replaying the turn. */ }
}
