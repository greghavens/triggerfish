/** @module core/security/browser_projections */

/** Exact model-visible expressions mapped to native, read-only page projections. */
export const browserProjections = {
  "document.title": "title",
  "document.readyState": "ready",
  "location.href": "url",
  "location.origin": "origin",
  "window.innerWidth": "width",
  "window.innerHeight": "height",
  "el => el.textContent": "text",
  "el => el.id": "id",
  "el => el.className": "class",
  "el => el.getAttribute('data-testid')": "testid",
  "el => el.getAttribute('aria-label')": "label",
  "el => getComputedStyle(el).display": "display",
} as const;
export const browserPageCalls = new Map<string, string>();
for (
  const [method, op] of [["title", "title"], ["url", "url"], [
    "viewportSize",
    "viewport",
  ]]
) {
  for (const wait of ["", "await "]) {
    const operation = wait + "page." + method + "()";
    browserPageCalls.set("async page => " + operation, op);
    browserPageCalls.set("async page => { return " + operation + "; }", op);
  }
}

/** Accept one visible-target selector without attribute tests, combinators or pseudo-classes. */
export function isSimpleBrowserSelector(value: unknown): value is string {
  return typeof value === "string" &&
    /^(?:[.#][A-Za-z_][A-Za-z0-9_-]{0,95}|[a-z][a-z0-9-]{0,31})$/.test(value);
}
