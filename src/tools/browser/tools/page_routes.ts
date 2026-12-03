import type { HTTPRequest, Page } from "puppeteer-core";
import { RE2JS } from "re2js";
import type { ToolExecutionContext } from "../../../core/types/tool.ts";
import { BrowserCommandRefused } from "./page_interactions.ts";

type Rule = {
  scope: object;
  pattern: string;
  status: number | null;
  matcher: RE2JS;
  current(): boolean;
};
const staticResources = new Set(["image", "media", "font"]);
export function isPageRoute(name: string) {
  return name === "browser_route" || name === "browser_route_list" ||
    name === "browser_unroute";
}

/** A document-local negative filter, evaluated only after the ordinary request guard. */
export function createPageRoutes(page: Page) {
  const rules = new Map<string, Rule>();
  let generation = 0;
  function prune() {
    for (const [pattern, rule] of rules) {
      if (!rule.current()) rules.delete(pattern);
    }
  }
  function patternFrom(raw: unknown) {
    if (
      typeof raw !== "string" || !raw.length || raw.length > 200 ||
      !(raw.startsWith("/") || raw.startsWith("**/")) ||
      !/^[a-zA-Z0-9._%/*-]+$/.test(raw)
    ) {
      throw new BrowserCommandRefused(
        "Use a path glob beginning with / or **/.",
      );
    }
    return raw;
  }
  return {
    clear() {
      generation++;
      rules.clear();
    },
    match(request: HTTPRequest) {
      if (
        !rules.size || request.frame() !== page.mainFrame() ||
        request.isNavigationRequest() ||
        !staticResources.has(request.resourceType())
      ) return;
      const url = URL.parse(request.url());
      if (
        !url || url.origin !== URL.parse(page.url())?.origin ||
        url.pathname.length > 4096
      ) return;
      prune();
      for (const rule of rules.values()) {
        if (rule.matcher.matcher(url.pathname).matches()) {
          return { status: rule.status };
        }
      }
    },
    run(
      name: string,
      input: Record<string, unknown>,
      context: ToolExecutionContext | undefined,
      source: () => boolean,
    ) {
      prune();
      const scope = context?.browserSessionScope;
      if (!scope || !context?.isBrowserSessionCurrent?.()) {
        throw new BrowserCommandRefused("Browser route authority unavailable.");
      }
      const stamp = generation;
      const ownerCurrent = () =>
        generation === stamp && context.isBrowserSessionCurrent!() && source();
      context.bindResponseSource?.(ownerCurrent);
      if (name === "browser_route_list") {
        const visible = [...rules.values()].filter((rule) =>
          rule.scope === scope
        );
        context?.bindResponseSource?.(() =>
          source() &&
          visible.every((rule) =>
            rules.get(rule.pattern) === rule && rule.current()
          )
        );
        return JSON.stringify({
          routes: visible.map(({ pattern, status }) => ({ pattern, status })),
        });
      }
      if (name === "browser_unroute") {
        const selected = input.pattern === undefined
          ? undefined
          : patternFrom(input.pattern);
        const remove = [...rules].filter(([pattern, rule]) =>
          rule.scope === scope &&
          (selected === undefined || pattern === selected)
        );
        if (!context.afterApprovedResponse) throw new BrowserCommandRefused();
        context.afterApprovedResponse((approved) => {
          if (approved !== "Done." || !ownerCurrent()) {
            throw new BrowserCommandRefused();
          }
          for (const [pattern, rule] of remove) {
            if (rules.get(pattern) === rule) rules.delete(pattern);
          }
          return Promise.resolve();
        });
        return "Done.";
      }
      const owner = context?.isBrowserSessionCurrent;
      if (!owner?.() || !context?.afterApprovedResponse) {
        throw new BrowserCommandRefused("Browser route authority unavailable.");
      }
      const pattern = patternFrom(input.pattern);
      const status = input.status ?? null;
      if (
        status !== null &&
        (typeof status !== "number" || !Number.isInteger(status) ||
          status < 400 || status > 599)
      ) {
        throw new BrowserCommandRefused(
          "Use a 4xx or 5xx status to simulate a failed asset response.",
        );
      }
      if (
        (rules.has(pattern) && rules.get(pattern)!.scope !== scope) ||
        (!rules.has(pattern) && rules.size >= 16)
      ) {
        throw new BrowserCommandRefused("The document already has 16 routes.");
      }
      const expression = pattern.replace(
        /[.]|\*\*|\*/g,
        (part) => part === "." ? "\\." : part === "**" ? ".*" : "[^/]*",
      );
      const rule = {
        scope,
        pattern,
        status,
        matcher: RE2JS.compile(expression),
        current: ownerCurrent,
      };
      context.afterApprovedResponse((text) => {
        if (
          text !== "Done." || !rule.current() ||
          ((rules.has(pattern) && rules.get(pattern)!.scope !== scope) ||
            (!rules.has(pattern) && rules.size >= 16))
        ) {
          return Promise.reject(new BrowserCommandRefused());
        }
        rules.set(pattern, rule);
        return Promise.resolve();
      });
      return "Done.";
    },
  };
}
