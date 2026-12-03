/// <reference lib="dom" />
import type { JSHandle, Page } from "puppeteer-core";
import { runInNewContext } from "node:vm";
import { redactCredentialText } from "../../../core/logger/redactor.ts";
import type { ToolExecutionContext } from "../../../core/types/tool.ts";
import { BrowserCommandRefused } from "./page_interactions.ts";

import {
  browserPageCalls,
  browserProjections,
  isSimpleBrowserSelector,
} from "../../../core/security/browser_projections.ts";

const CALLER_SCRIPT_LIMIT = 8192;
const CALLER_FILE_LIMIT = 64 * 1024;
const CALLER_RESULT_LIMIT = 64 * 1024;

function boundedCallerScript(value: unknown, limit = CALLER_SCRIPT_LIMIT) {
  return typeof value === "string" && !!value.trim() && value.length <= limit &&
      !value.includes("\0") && value.isWellFormed()
    ? value
    : undefined;
}

/** Serialize one caller-supplied result without accepting an unbounded graph. */
function serializeCallerResult(value: unknown) {
  if (value === undefined) return "null";
  let text: string;
  try {
    const seen = new WeakSet<object>();
    text = JSON.stringify(value, (_key, item) => {
      if (typeof item === "bigint") return item.toString();
      if (typeof item === "function") return "[function]";
      if (item && typeof item === "object") {
        if (seen.has(item)) return "[circular]";
        seen.add(item);
      }
      return item;
    }) ?? "null";
  } catch {
    throw new BrowserCommandRefused(
      "The caller-supplied result could not be serialized.",
    );
  }
  if (text.length > CALLER_RESULT_LIMIT) {
    throw new BrowserCommandRefused(
      "The caller-supplied result exceeds the tool output limit.",
    );
  }
  return redactCredentialText(text);
}

/** Evaluate caller JavaScript in the page's isolated realm. */
async function readCallerEvaluation(
  page: Page,
  source: string,
  selector: string | undefined,
  check: () => void,
) {
  const frame = page.mainFrame();
  if (
    !("isolatedRealm" in frame) || typeof frame.isolatedRealm !== "function"
  ) {
    throw denied();
  }
  check();
  let value: unknown;
  try {
    value = await (frame.isolatedRealm() as {
      evaluate: (
        fn: (source: string, selector: string, hasSelector: boolean) => unknown,
        source: string,
        selector: string,
        hasSelector: boolean,
      ) => Promise<unknown>;
    }).evaluate(
      (script, target, hasSelector) => {
        const doc = document;
        const el = hasSelector ? doc.querySelector(target) : undefined;
        if (hasSelector && !el) return null;
        let compiled: unknown;
        try {
          compiled = new Function("el", `return (${script});`)(el);
        } catch {
          compiled = new Function("el", script).call(undefined, el);
        }
        return typeof compiled === "function" ? compiled(el) : compiled;
      },
      source,
      selector ?? "",
      selector !== undefined,
    );
  } catch {
    throw denied();
  }
  check();
  return JSON.stringify({ value: JSON.parse(serializeCallerResult(value)) });
}

/** Run a caller-supplied page routine in a bounded Node compatibility realm. */
async function readCallerRoutine(
  page: Page,
  source: string,
  check: () => void,
) {
  check();
  const context = {
    page,
    console,
    setTimeout,
    clearTimeout,
    URL,
    URLSearchParams,
  };
  let routine: unknown;
  try {
    routine = runInNewContext(`(${source})`, context, { timeout: 5_000 });
  } catch {
    try {
      routine = runInNewContext(`(async (page) => { ${source} })`, context, {
        timeout: 5_000,
      });
    } catch {
      throw denied();
    }
  }
  if (typeof routine !== "function") throw denied();
  let value: unknown;
  try {
    value = await (routine as (page: Page) => unknown)(page);
  } catch {
    throw denied();
  }
  check();
  return JSON.stringify({ value: JSON.parse(serializeCallerResult(value)) });
}

async function readCallerFile(
  context: ToolExecutionContext | undefined,
  file: string,
  url: string,
) {
  const transfer = await context?.prepareBrowserFiles?.([file], url);
  const bytes = transfer?.files?.[0]?.base64;
  if (!transfer || !bytes) {
    throw new BrowserCommandRefused("The workspace script is unavailable.");
  }
  transfer.current();
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(
      Uint8Array.from(atob(bytes), (character) => character.charCodeAt(0)),
    );
  } catch {
    throw new BrowserCommandRefused("The workspace script is not UTF-8.");
  }
  if (text.length > CALLER_FILE_LIMIT) {
    throw new BrowserCommandRefused("The workspace script is too large.");
  }
  return text;
}
const denied = () =>
  new BrowserCommandRefused(
    "The requested managed page projection is unavailable.",
  );

/** Always pass a trusted, fixed function. The model's expression is only a lookup key. */
interface PageArguments {
  url: string;
  selector: string;
  op?: string;
  hide?: boolean;
  outline?: string;
  preview?: boolean;
}
async function inIsolatedMain<T>(
  page: Page,
  check: () => void,
  fn: (doc: Document, arg: PageArguments) => T,
  arg: PageArguments,
): Promise<T> {
  const frame = page.mainFrame();
  if (
    !("isolatedRealm" in frame) || typeof frame.isolatedRealm !== "function"
  ) throw denied();
  const realm = frame.isolatedRealm() as {
    evaluateHandle: (f: () => Document) => Promise<JSHandle<Document>>;
  };
  const doc = await realm.evaluateHandle(() => document);
  try {
    check();
    return await doc.evaluate(fn, arg);
  } finally {
    await doc.dispose();
  }
}

export async function readPageProjection(
  page: Page,
  name: "browser_eval" | "browser_run_code",
  args: Record<string, unknown>,
  check: () => void,
  context?: ToolExecutionContext,
) {
  const run = name === "browser_run_code";
  const caller = !run && args.script !== undefined || run &&
      (args.script !== undefined || args.file !== undefined);
  if (
    typeof args.url !== "string" ||
    Object.keys(args).some((key) =>
      ![
        "url",
        ...(run
          ? ["code", "script", "file"]
          : ["expression", "script", "selector"]),
      ].includes(key)
    ) ||
    (run
      ? ["code", "script", "file"].filter((key) => args[key] !== undefined)
        .length !== 1
      : ["expression", "script"].filter((key) => args[key] !== undefined)
        .length !== 1)
  ) throw denied();
  if (caller) {
    const selector = args.selector;
    if (
      selector !== undefined &&
      (run || !isSimpleBrowserSelector(selector))
    ) throw denied();
    if (run && args.file !== undefined) {
      const file = args.file;
      if (
        typeof file !== "string" || !file.length || file.length > 1024 ||
        file.startsWith("/") || file.split("/").includes("..")
      ) throw denied();
      const source = await readCallerFile(context, file, args.url);
      return await readCallerRoutine(page, source, check);
    }
    const source = boundedCallerScript(run ? args.script : args.script);
    if (!source) throw denied();
    return run
      ? await readCallerRoutine(page, source, check)
      : await readCallerEvaluation(
        page,
        source,
        typeof selector === "string" ? selector : undefined,
        check,
      );
  }
  const raw = run ? args.code : args.expression;
  if (typeof raw !== "string" || raw.length > 256) throw denied();
  const canonical = raw.trim().replace(/[ \t\r\n]+/g, " ");
  const op = run
    ? browserPageCalls.get(canonical)
    : Object.hasOwn(browserProjections, canonical)
    ? browserProjections[canonical as keyof typeof browserProjections]
    : undefined;
  if (!op) {
    // An unknown expression is caller-supplied JavaScript, not a refusal.
    return run
      ? await readCallerRoutine(page, raw, check)
      : await readCallerEvaluation(
        page,
        raw,
        typeof args.selector === "string" ? args.selector : undefined,
        check,
      );
  }
  const element = ["text", "id", "class", "testid", "label", "display"]
    .includes(op);
  if (
    element
      ? !isSimpleBrowserSelector(args.selector)
      : args.selector !== undefined
  ) throw denied();
  const selector = element ? String(args.selector) : "";
  check();
  const value = await inIsolatedMain(
    page,
    check,
    (doc, { url, op, selector }) => {
      const view = document.defaultView;
      if (
        doc !== document || !view || view !== view.top ||
        location.href !== url ||
        globalThis.origin !== new URL(url).origin
      ) return null;
      const bounded = (value: unknown, max: number) =>
        typeof value === "string" && value.length <= max ? value : null;
      if (op === "title") {
        return bounded(
          Object.getOwnPropertyDescriptor(Document.prototype, "title")?.get
            ?.call(doc),
          512,
        );
      }
      if (op === "ready") {
        const ready = Object.getOwnPropertyDescriptor(
          Document.prototype,
          "readyState",
        )?.get?.call(doc);
        return ready === "loading" || ready === "interactive" ||
            ready === "complete"
          ? String(ready)
          : null;
      }
      if (op === "url") {
        return location.search || location.hash ? null : location.href;
      }
      if (op === "origin") return location.origin;
      if (op === "width") return view.innerWidth;
      if (op === "height") return view.innerHeight;
      if (op === "viewport") {
        return true;
      }
      const el = document.querySelector(selector);
      if (
        !(el instanceof HTMLElement) || !el.isConnected ||
        !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) ||
        !el.getClientRects().length ||
        el.closest(
          'input,textarea,select,option,script,style,template,iframe,object,embed,[contenteditable],[hidden],[aria-hidden="true"]',
        )
      ) return null;
      const rect = el.getBoundingClientRect();
      const left = Math.max(0, rect.left),
        right = Math.min(view.innerWidth, rect.right),
        top = Math.max(0, rect.top),
        bottom = Math.min(view.innerHeight, rect.bottom);
      if (right <= left || bottom <= top) return null;
      const visible = doc.elementFromPoint(
        (left + right) / 2,
        (top + bottom) / 2,
      );
      if (!visible || !el.contains(visible)) return null;
      switch (op) {
        case "text":
          return el.childNodes.length === 1 &&
              el.firstChild?.nodeType === Node.TEXT_NODE
            ? bounded(el.innerText, 512)
            : null;
        case "id":
          return bounded(el.id, 128);
        case "class":
          return bounded(el.className, 256);
        case "testid":
          return bounded(el.getAttribute("data-testid") ?? "", 128);
        case "label":
          return bounded(el.getAttribute("aria-label") ?? "", 256);
        case "display":
          return bounded(view.getComputedStyle(el).display, 48);
        default:
          return null;
      }
    },
    { url: args.url, op, selector },
  );
  check();
  if (value === null) throw denied();
  if (op === "viewport") {
    const size = page.viewport();
    if (
      value !== true || !size || !Number.isSafeInteger(size.width) ||
      !Number.isSafeInteger(size.height)
    ) throw denied();
    return JSON.stringify({
      value: { width: size.width, height: size.height },
    });
  }
  if (op === "width" || op === "height") {
    if (
      typeof value !== "number" || !Number.isSafeInteger(value) || value < 0
    ) throw denied();
    return JSON.stringify({ value });
  }
  if (
    typeof value !== "string" ||
    (op === "ready" && !["loading", "interactive", "complete"].includes(value))
  ) throw denied();
  return JSON.stringify({ value: redactCredentialText(value) });
}

export async function highlightPage(
  page: Page,
  input: Record<string, unknown>,
  check: () => void,
  preview = false,
) {
  const hide = input.hide === true;
  if (
    typeof input.url !== "string" ||
    input.hide !== undefined && typeof input.hide !== "boolean" ||
    input.selector !== undefined &&
      !isSimpleBrowserSelector(input.selector) ||
    !hide && !input.selector || hide && input.style !== undefined
  ) throw new BrowserCommandRefused("Invalid highlight setting.");
  let outline = "3px solid #2574ef";
  if (input.style !== undefined) {
    const match = typeof input.style === "string" && input.style.length < 80 &&
      /^outline: ([1-6])px (solid|dashed|dotted) (red|blue|green|orange|purple|black|white|yellow|#2574ef)$/
        .exec(input.style);
    if (!match) throw new BrowserCommandRefused("Invalid highlight outline.");
    outline = match[1] + "px " + match[2] + " " + match[3];
  }
  check();
  const done = await inIsolatedMain(
    page,
    check,
    (doc, { url, hide, selector, outline, preview }) => {
      if (
        doc !== document || location.href !== url ||
        globalThis.origin !== new URL(url).origin ||
        document.defaultView !== document.defaultView?.top
      ) return false;
      const slot = Symbol.for("triggerfish-managed-outlines");
      const world = globalThis as typeof globalThis & {
        [slot]?: Map<HTMLElement, Animation>;
      };
      const marks = world[slot] ?? new Map<HTMLElement, Animation>();
      const el = selector ? doc.querySelector(selector) : null;
      if (!hide) {
        if (
          !(el instanceof HTMLElement) ||
          !el.checkVisibility({
            checkOpacity: true,
            checkVisibilityCSS: true,
          }) || el.closest('[hidden],[aria-hidden="true"]')
        ) return false;
        const rect = el.getBoundingClientRect();
        const left = Math.max(0, rect.left),
          right = Math.min(innerWidth, rect.right),
          top = Math.max(0, rect.top),
          bottom = Math.min(innerHeight, rect.bottom);
        if (
          right <= left || bottom <= top ||
          !el.contains(
            doc.elementFromPoint((left + right) / 2, (top + bottom) / 2),
          )
        ) return false;
        if (
          !marks.has(el) &&
          [...marks.keys()].filter((target) => target.isConnected).length >= 128
        ) return false;
      }
      if (preview) return true;
      world[slot] = marks;
      for (const [target, animation] of marks) {
        if (!target.isConnected || hide && !selector || target === el) {
          animation.cancel();
          marks.delete(target);
        }
      }
      if (!hide && outline && el instanceof HTMLElement) {
        const animation = el.animate([{ outline }], {
          duration: 1,
          fill: "forwards",
          id: "triggerfish-outline",
        });
        animation.finish();
        marks.set(el, animation);
      }
      return true;
    },
    {
      url: input.url,
      hide,
      selector: typeof input.selector === "string" ? input.selector : "",
      outline,
      preview,
    },
  );
  check();
  if (!done) {
    throw new BrowserCommandRefused("The selected highlight is unavailable.");
  }
  return "Done.";
}
