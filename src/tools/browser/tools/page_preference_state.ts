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
        Object.keys(args).some((k) => k !== "url" && (save || k !== "state"))
      ) throw refuse();
      const origin = new URL(url).origin;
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
