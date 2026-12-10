/** @module tools/browser/tools/page_preference_state */

import type { Page } from "puppeteer-core";
import type { ToolExecutionContext } from "../../../core/types/tool.ts";
import {
  BROWSER_PREFERENCES,
  isBrowserPreferenceKey,
  isBrowserPreferenceValue,
} from "../../../core/security/browser_preferences.ts";
import { BrowserCommandRefused } from "./page_interactions.ts";
import { bindPreferenceDocument } from "./preference_document.ts";
import { cookieAccess } from "./page_cookie_preferences.ts";
import { accessStorage } from "./page_preferences.ts";

const areas = ["localstorage", "sessionstorage", "cookies"] as const;
type Area = typeof areas[number];
type Values = Partial<Record<keyof typeof BROWSER_PREFERENCES, string>>;
type State = { version: 1; origin: string } & Record<Area, Values>;
type AuthCookie = {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
  readonly path: string;
  readonly expires?: number;
  readonly httpOnly?: boolean;
  readonly secure?: boolean;
  readonly sameSite?: string;
};
type AuthState = {
  readonly version: 2;
  readonly origin: string;
  readonly cookies: readonly AuthCookie[];
  readonly localstorage: Readonly<Record<string, string>>;
  readonly sessionstorage: Readonly<Record<string, string>>;
};
type Status = "verified" | "failed" | "skipped";
const refuse = () =>
  new BrowserCommandRefused("The managed preference snapshot is unavailable.");
const record = (x: unknown): x is Record<string, unknown> =>
  !!x && typeof x === "object" && !Array.isArray(x) &&
  (Object.getPrototypeOf(x) === Object.prototype ||
    Object.getPrototypeOf(x) === null);

function values(input: unknown): Values {
  if (!record(input)) throw refuse();
  const result: Values = {};
  for (const [key, value] of Object.entries(input)) {
    if (!isBrowserPreferenceKey(key) || !isBrowserPreferenceValue(key, value)) {
      throw refuse();
    }
    result[key] = value;
  }
  return result;
}
function parseState(raw: unknown, origin: string): State {
  if (
    !record(raw) || raw.version !== 1 || raw.origin !== origin ||
    Object.keys(raw).length !== 5
  ) throw refuse();
  return {
    version: 1,
    origin,
    localstorage: values(raw.localstorage),
    sessionstorage: values(raw.sessionstorage),
    cookies: values(raw.cookies),
  };
}

function parseAuthState(raw: unknown, origin: string): AuthState | undefined {
  if (
    !record(raw) || raw.version !== 2 || raw.origin !== origin ||
    !Array.isArray(raw.cookies) || raw.cookies.length > 512 ||
    !record(raw.localstorage) || !record(raw.sessionstorage) ||
    Object.keys(raw).length !== 5
  ) return;
  const text = (value: unknown, limit = 8192) =>
    typeof value === "string" && value.length <= limit;
  const cookies: AuthCookie[] = [];
  for (const value of raw.cookies) {
    if (
      !record(value) || !text(value.name, 256) || !text(value.value) ||
      !text(value.domain, 512) || !text(value.path, 512) ||
      (value.expires !== undefined &&
        (typeof value.expires !== "number" ||
          !Number.isFinite(value.expires))) ||
      (value.httpOnly !== undefined && typeof value.httpOnly !== "boolean") ||
      (value.secure !== undefined && typeof value.secure !== "boolean") ||
      (value.sameSite !== undefined && !text(value.sameSite, 32))
    ) return;
    cookies.push({
      name: value.name as string,
      value: value.value as string,
      domain: value.domain as string,
      path: value.path as string,
      ...(typeof value.expires === "number" && { expires: value.expires }),
      ...(typeof value.httpOnly === "boolean" && { httpOnly: value.httpOnly }),
      ...(typeof value.secure === "boolean" && { secure: value.secure }),
      ...(typeof value.sameSite === "string" && { sameSite: value.sameSite }),
    });
  }
  const stores = (value: unknown) => {
    if (!record(value)) return;
    const entries: [string, string][] = [];
    for (const [key, item] of Object.entries(value)) {
      if (!text(key, 1024) || !text(item)) return;
      entries.push([key, item as string]);
    }
    return Object.fromEntries(entries);
  };
  const localstorage = stores(raw.localstorage);
  const sessionstorage = stores(raw.sessionstorage);
  return localstorage && sessionstorage
    ? { version: 2, origin, cookies, localstorage, sessionstorage }
    : undefined;
}

/** Read or restore the origin-bound authentication state through the live page. */
function createAuthState(page: Page, url: string, check: () => void) {
  const origin = new URL(url).origin;
  async function read() {
    check();
    const cookies = (await page.cookies(url)).map((cookie) => ({
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path: cookie.path,
      ...(cookie.expires >= 0 && { expires: cookie.expires }),
      ...(cookie.httpOnly && { httpOnly: true }),
      ...(cookie.secure && { secure: true }),
      ...(cookie.sameSite && { sameSite: cookie.sameSite }),
    }));
    const stores = await page.evaluate(() => ({
      localstorage: Object.fromEntries(
        Object.keys(localStorage).map((
          key,
        ) => [key, localStorage.getItem(key)!]),
      ),
      sessionstorage: Object.fromEntries(
        Object.keys(sessionStorage).map((key) => [
          key,
          sessionStorage.getItem(key)!,
        ]),
      ),
    }));
    check();
    return {
      version: 2 as const,
      origin,
      cookies,
      localstorage: stores.localstorage,
      sessionstorage: stores.sessionstorage,
    };
  }
  async function write(state: AuthState) {
    check();
    await page.setCookie(...state.cookies.map((cookie) => ({
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path: cookie.path,
      ...(cookie.expires !== undefined && { expires: cookie.expires }),
      ...(cookie.httpOnly !== undefined && { httpOnly: cookie.httpOnly }),
      ...(cookie.secure !== undefined && { secure: cookie.secure }),
      ...(cookie.sameSite && {
        sameSite: cookie.sameSite as "Strict" | "Lax" | "None",
      }),
    })));
    await page.evaluate(({ localstorage, sessionstorage }) => {
      localStorage.clear();
      sessionStorage.clear();
      for (const [key, value] of Object.entries(localstorage)) {
        localStorage.setItem(key, value);
      }
      for (const [key, value] of Object.entries(sessionstorage)) {
        sessionStorage.setItem(key, value);
      }
    }, {
      localstorage: state.localstorage,
      sessionstorage: state.sessionstorage,
    });
    check();
    await read();
    return true;
  }
  return { read, write };
}

/** One bounded outcome per managed page. The next save reads actual browser values independently. */
export function createPreferenceState() {
  let pending = Promise.resolve();
  function serialized<T>(action: () => Promise<T>) {
    const result = pending.then(action);
    pending = result.then(() => {}, () => {});
    return result;
  }
  let last: {
    document: string;
    scope: object;
    ownerCurrent: () => boolean;
    outcomes: Record<Area, Status>;
  } | undefined;
  return {
    async run(
      name: "browser_state_save" | "browser_state_load",
      args: Record<string, unknown>,
      page: Page,
      url: string,
      context: ToolExecutionContext | undefined,
      check: () => void,
    ) {
      const save = name === "browser_state_save";
      const owner = context?.isBrowserSessionCurrent,
        scope = context?.browserSessionScope;
      if (
        !owner?.() || !scope || !save && !context?.afterApprovedResponse ||
        Object.keys(args).some((k) =>
          k !== "url" && (save ? k !== "mode" : k !== "state")
        ) ||
        (args.mode !== undefined &&
          args.mode !== "preferences" && args.mode !== "auth")
      ) throw refuse();
      const origin = new URL(url).origin;
      const auth = args.mode === "auth" ||
        (!save && record(args.state) &&
          (args.state as Record<string, unknown>).version === 2);
      if (auth) {
        const live = createAuthState(page, url, check);
        if (save) {
          return await serialized(async () =>
            JSON.stringify({ state: await live.read(), lastLoad: null })
          );
        }
        const target = parseAuthState(args.state, origin);
        if (!target) throw refuse();
        const receipt = JSON.stringify({
          operation: "restore-auth",
          origin,
          cookies: target.cookies.length,
          localstorage: Object.keys(target.localstorage).length,
          sessionstorage: Object.keys(target.sessionstorage).length,
        });
        context!.afterApprovedResponse!((text) =>
          serialized(async () => {
            if (text !== receipt) throw refuse();
            check();
            if (!await live.write(target) || !owner()) throw refuse();
          })
        );
        return receipt;
      }
      const incoming = save ? undefined : parseState(args.state, origin);
      const doc = await bindPreferenceDocument(page, url, context, check);
      async function readArea(area: Area): Promise<Values> {
        if (area !== "cookies") {
          return values(
            await doc.call(accessStorage.toString(), [
              url,
              area === "localstorage",
              "list",
              "",
              "",
              BROWSER_PREFERENCES,
            ]),
          );
        }
        const found: Values = {};
        for (
          const key of Object.keys(BROWSER_PREFERENCES).filter(
            isBrowserPreferenceKey,
          )
        ) {
          const r = await doc.call(cookieAccess.toString(), [
            url,
            "read",
            true,
            key,
            "",
            BROWSER_PREFERENCES[key],
          ]);
          if (r.state === "present" && isBrowserPreferenceValue(key, r.value)) {
            found[key] = r.value;
          } else if (r.state !== "absent" && r.state !== "ineligible") {
            throw refuse();
          }
        }
        return found;
      }
      if (save) {
        return await serialized(async () => {
          const state = {
            version: 1,
            origin,
            localstorage: await readArea("localstorage"),
            sessionstorage: await readArea("sessionstorage"),
            cookies: await readArea("cookies"),
          };
          const previous = last;
          const current = () =>
            !!previous && last === previous &&
            previous.document === doc.identity && previous.scope === scope &&
            previous.ownerCurrent();
          const lastLoad = current() ? previous!.outcomes : null;
          if (lastLoad) context?.bindResponseSource?.(current);
          return JSON.stringify({ state, lastLoad });
        });
      }
      const target = incoming!;
      const receipt = JSON.stringify({
        operation: "merge",
        requested: target,
        stores: areas.filter((area) => Object.keys(target[area]).length),
        readback: "browser_state_save",
      });
      context!.afterApprovedResponse!((text) =>
        serialized(async () => {
          if (text !== receipt) throw refuse();
          check();
          last = undefined;
          const outcomes: Record<Area, Status> = {
            localstorage: "skipped",
            sessionstorage: "skipped",
            cookies: "skipped",
          };
          for (const area of areas) {
            const desired = target[area];
            const keys = Object.keys(desired).filter(isBrowserPreferenceKey);
            if (!keys.length) continue;
            try {
              for (const key of keys) {
                const value = desired[key]!;
                if (area === "cookies") {
                  const params = [
                    url,
                    "read",
                    true,
                    key,
                    "",
                    BROWSER_PREFERENCES[key],
                  ];
                  const old = await doc.call(cookieAccess.toString(), params);
                  if (old.state === "present" && old.value === value) continue;
                  if (old.state !== "absent" && old.state !== "present") {
                    throw refuse();
                  }
                  if (
                    await doc.call(cookieAccess.toString(), [
                      url,
                      "set",
                      true,
                      key,
                      value,
                      BROWSER_PREFERENCES[key],
                    ]) !== true
                  ) throw refuse();
                } else if (
                  await doc.call(accessStorage.toString(), [
                    url,
                    area === "localstorage",
                    "set",
                    key,
                    value,
                    BROWSER_PREFERENCES,
                  ]) !== true
                ) throw refuse();
              }
              const after = await readArea(area);
              outcomes[area] = keys.every((key) => after[key] === desired[key])
                ? "verified"
                : "failed";
            } catch {
              // Do not report success after a partial write. Each later native operation reauthorizes.
              check();
              outcomes[area] = "failed";
            }
          }
          check();
          if (!owner()) throw refuse();
          last = {
            document: doc.identity,
            scope,
            ownerCurrent: owner,
            outcomes,
          };
        })
      );
      return receipt;
    },
  };
}
