/**
 * Ordered, filtered and cursor-paginated listing of project Code sessions.
 *
 * Follows upstream `session.list`: a first page takes `order`, filters and
 * `limit`; responses carry opaque `cursor.previous` / `cursor.next` values that
 * capture the page's filters, order and a keyset anchor. When a cursor is
 * supplied, other filters are ignored. Cursors are bound to the listing scope
 * and are restricted to URL-safe base64 so they can be passed on a command line.
 *
 * @module
 */

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
/** Cursors only contain URL-safe base64 characters, so shells pass them verbatim. */
export const sessionCursorPattern = /^[A-Za-z0-9_-]{1,8192}$/;
/** Stored timestamps are ISO strings; the bound only keeps cursors small. */
const maxTimeLength = 64;
const defaultLimit = 50;
export const maxSessionPageLimit = 200;
const maxSearchLength = 512;

export type SessionOrder = "asc" | "desc";
export type SessionDirection = "previous" | "next";

export interface SessionListFilter {
  readonly order: SessionOrder;
  readonly search?: string;
  /** true: only archived, false: exclude archived, undefined: both. */
  readonly archived?: boolean;
}

export interface SessionListAnchor {
  readonly id: string;
  /** The session's `updatedAt`, or "" when it has none. */
  readonly time: string;
  readonly direction: SessionDirection;
  /** Disambiguates identical IDs at different catalog locations. */
  readonly location?: string;
  /** Include the previous page's edge when returning from an empty page. */
  readonly inclusive?: true;
}

export interface SessionPageRequest {
  readonly filter: SessionListFilter;
  readonly limit: number;
  readonly anchor?: SessionListAnchor;
}

export interface SessionPageItem {
  readonly id: string;
  readonly updatedAt: string | null;
  readonly location?: string;
}

export class InvalidSessionCursorError extends Error {
  constructor() {
    super("Invalid session cursor.");
    this.name = "InvalidSessionCursorError";
  }
}

/** Callers that supply none of these fields keep the unpaginated response. */
export function wantsSessionPage(request: Record<string, unknown>) {
  return request.search !== undefined || request.limit !== undefined || request.cursor !== undefined ||
    request.order !== undefined || request.archived !== undefined;
}

function base64UrlEncode(text: string | Uint8Array) {
  const bytes = typeof text === "string" ? new TextEncoder().encode(text) : text;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_")
    .replace(/=+$/, "");
}

function base64UrlDecode(value: string) {
  const padded = value.replaceAll("-", "+").replaceAll("_", "/") +
    "=".repeat((4 - value.length % 4) % 4);
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

/** A short digest binds cursors to one listing scope without revealing it. */
async function scopeTag(scope: string) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode("project-session-cursor:" + scope),
  );
  return base64UrlEncode(new Uint8Array(digest)).slice(0, 22);
}

function validSearch(value: unknown): value is string {
  return typeof value === "string" && value.length <= maxSearchLength;
}

function validAnchor(value: unknown): value is SessionListAnchor {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const anchor = value as Record<string, unknown>;
  return Object.keys(anchor).every((key) => ["id", "time", "direction", "location", "inclusive"].includes(key)) &&
    typeof anchor.id === "string" && uuid.test(anchor.id) &&
    typeof anchor.time === "string" && anchor.time.length <= maxTimeLength &&
    !/[\p{Cc}\p{Cf}]/u.test(anchor.time) &&
    (anchor.direction === "previous" || anchor.direction === "next") &&
    (anchor.inclusive === undefined || anchor.inclusive === true) &&
    (anchor.location === undefined ||
      typeof anchor.location === "string" && /^[a-zA-Z0-9_-]{1,128}:[a-zA-Z0-9_-]{1,128}:[A-Z]+$/.test(anchor.location));
}

export async function encodeSessionCursor(
  scope: string,
  filter: SessionListFilter,
  anchor: SessionListAnchor,
) {
  return base64UrlEncode(JSON.stringify({
    v: 1,
    s: await scopeTag(scope),
    o: filter.order,
    ...(filter.search !== undefined && { q: filter.search }),
    ...(filter.archived !== undefined && { a: filter.archived }),
    k: {
      id: anchor.id, time: anchor.time, direction: anchor.direction,
      location: anchor.location, inclusive: anchor.inclusive,
    },
  }));
}

export async function decodeSessionCursor(
  scope: string,
  cursor: unknown,
): Promise<{ filter: SessionListFilter; anchor: SessionListAnchor }> {
  if (typeof cursor !== "string" || !sessionCursorPattern.test(cursor)) {
    throw new InvalidSessionCursorError();
  }
  let raw: unknown;
  try {
    raw = JSON.parse(base64UrlDecode(cursor));
  } catch {
    throw new InvalidSessionCursorError();
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new InvalidSessionCursorError();
  }
  const data = raw as Record<string, unknown>;
  const allowed = new Set(["v", "s", "o", "q", "a", "k"]);
  if (
    Object.keys(data).some((key) => !allowed.has(key)) ||
    data.v !== 1 || data.s !== await scopeTag(scope) ||
    (data.o !== "asc" && data.o !== "desc") ||
    (data.q !== undefined && !validSearch(data.q)) ||
    (data.a !== undefined && typeof data.a !== "boolean") ||
    !validAnchor(data.k)
  ) throw new InvalidSessionCursorError();
  return {
    filter: {
      order: data.o as SessionOrder,
      ...(data.q !== undefined && { search: data.q as string }),
      ...(data.a !== undefined && { archived: data.a as boolean }),
    },
    anchor: data.k as SessionListAnchor,
  };
}

/** Validate a paginated `sessions` request; a cursor replaces other filters. */
export async function parseSessionPageRequest(
  scope: string,
  request: Record<string, unknown>,
): Promise<SessionPageRequest> {
  const { limit } = request;
  if (
    limit !== undefined &&
    (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 ||
      limit > maxSessionPageLimit)
  ) {
    throw new Error(
      `Choose a session page limit from 1 to ${maxSessionPageLimit}.`,
    );
  }
  const pageLimit = (limit as number | undefined) ?? defaultLimit;
  if (request.cursor !== undefined) {
    const { filter, anchor } = await decodeSessionCursor(
      scope,
      request.cursor,
    );
    return { filter, anchor, limit: pageLimit };
  }
  const { order, archived, includeArchived } = request;
  if (order !== undefined && order !== "asc" && order !== "desc") {
    throw new Error("Invalid session order.");
  }
  if (archived !== undefined && typeof archived !== "boolean") {
    throw new Error("Invalid session archive filter.");
  }
  if (request.query !== undefined && request.search !== undefined) {
    throw new Error("Invalid session search.");
  }
  const rawSearch = request.search ?? request.query;
  let search: string | undefined;
  if (rawSearch !== undefined) {
    if (!validSearch(rawSearch)) throw new Error("Invalid session search.");
    search = rawSearch.trim();
  }
  return {
    filter: {
      order: (order as SessionOrder | undefined) ?? "desc",
      ...(search && { search }),
      // Without an explicit filter, keep the legacy default of hiding archived sessions.
      ...(archived !== undefined
        ? { archived: archived as boolean }
        : includeArchived === true
        ? {}
        : { archived: false }),
    },
    limit: pageLimit,
  };
}

function compareText(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareAscending(a: SessionPageItem, b: SessionPageItem) {
  const at = a.updatedAt ?? "";
  const bt = b.updatedAt ?? "";
  return compareText(at, bt) || compareText(a.id, b.id) ||
    compareText(a.location ?? "", b.location ?? "");
}

/**
 * Select one page from already-filtered sessions. Ordering is by `updatedAt`
 * then ID, in the requested direction. Only the cursor back from an empty
 * page includes its anchor so the old page's boundary row can be recovered.
 */
export async function sessionPage<T extends SessionPageItem>(
  scope: string,
  items: readonly T[],
  page: SessionPageRequest,
) {
  const { filter, anchor, limit } = page;
  const direction = anchor?.direction ?? "next";
  const ascending = (filter.order === "asc") === (direction === "next");
  const sorted = items.toSorted((a, b) =>
    ascending ? compareAscending(a, b) : compareAscending(b, a)
  );
  const key = anchor && { id: anchor.id, updatedAt: anchor.time || null, location: anchor.location };
  const after = key
    ? sorted.filter((item) => {
      const order = compareAscending(item, key);
      return order === 0 ? anchor.inclusive === true : ascending ? order > 0 : order < 0;
    })
    : sorted;
  const hasMore = after.length > limit;
  const slice = after.slice(0, limit);
  const rows = direction === "previous" ? slice.toReversed() : slice;
  if (!rows.length && anchor && sorted.length) {
    const back = direction === "next" ? "previous" : "next";
    return {
      rows,
      cursor: { [back]: await encodeSessionCursor(scope, filter, { ...anchor, direction: back, inclusive: true }) },
    };
  }
  const first = rows[0];
  const last = rows.at(-1);
  const cursorFor = (item: T, to: SessionDirection) =>
    encodeSessionCursor(scope, filter, {
      id: item.id,
      time: item.updatedAt ?? "",
      direction: to,
      location: item.location,
    });
  const hasPrevious = direction === "previous" ? hasMore : anchor !== undefined;
  const hasNext = direction === "next" ? hasMore : anchor !== undefined;
  return {
    rows,
    cursor: {
      ...(first && hasPrevious &&
        { previous: await cursorFor(first, "previous") }),
      ...(last && hasNext && { next: await cursorFor(last, "next") }),
    },
  };
}
