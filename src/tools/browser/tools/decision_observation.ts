/// <reference lib="dom" />
/** @module tools/browser/tools/decision_observation */

import type { ElementHandle, Page } from "puppeteer-core";
import { isolatedMainDocument } from "./page_projections.ts";
import {
  BrowserCommandRefused,
  clickMainElement,
} from "./page_interactions.ts";
import type { DescribedAction } from "./system_one_control.ts";

export interface BrowserDecisionControl {
  id: string;
  kind: DescribedAction["kind"];
  label: string;
  options?: string[];
}

export interface BrowserDecisionPage {
  text: string;
  url: string;
  controls: BrowserDecisionControl[];
}

type ObservedDocument = Document & {
  __triggerfishControls?: Map<
    string,
    { element: HTMLElement; label: string; kind: DescribedAction["kind"] }
  >;
};

// These functions run in Chromium's isolated realm. Page scripts cannot mint a control ID.
function controlLabelFactory() {
  return (el: HTMLElement) => {
    const field = el instanceof HTMLInputElement ||
      el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement;
    return (el.getAttribute("aria-label") ||
      (field && el.labels?.[0]?.innerText) ||
      (el instanceof HTMLInputElement &&
        ["button", "submit"].includes(el.type) && el.value) ||
      (!field && !el.isContentEditable && el.innerText) ||
      el.getAttribute("placeholder") ||
      el.getAttribute("title") || "").trim().slice(0, 160);
  };
}

export async function observeDecisionPage(
  page: Page,
): Promise<BrowserDecisionPage> {
  const doc = await isolatedMainDocument(page);
  const label = await doc.evaluateHandle(controlLabelFactory);
  try {
    return await doc.evaluate(
      (document, labelSource, nonce) => {
        const d = document as ObservedDocument;
        const controls: BrowserDecisionControl[] = [];
        const refs: NonNullable<ObservedDocument["__triggerfishControls"]> =
          new Map();
        const elements = d.querySelectorAll<HTMLElement>(
          'a[href],button,[role="button"],[role="link"],input,textarea,select,[contenteditable="true"]',
        );
        for (const el of elements) {
          if (controls.length >= 64) break;
          if (
            el.matches(":disabled") ||
            el.closest('[aria-hidden="true"],[aria-disabled="true"]') ||
            !el.checkVisibility({
              checkOpacity: true,
              checkVisibilityCSS: true,
            })
          ) continue;
          const kind = el instanceof HTMLSelectElement ? "select" : el.matches(
              'textarea,[contenteditable="true"],input:not([type]),input:is([type="text"],[type="email"],[type="tel"],[type="search"],[type="url"],[type="number"])',
            )
            ? "type"
            : el.matches(
                'button,a[href],[role="link"],[role="button"],input:is([type="submit"],[type="button"])',
              )
            ? "click"
            : undefined;
          if (!kind) continue;
          const name = labelSource(el);
          if (!name) continue;
          const id = nonce + "-" + controls.length;
          controls.push({
            id,
            kind,
            label: name,
            ...(el instanceof HTMLSelectElement &&
              {
                options: Array.from(el.options).filter((o) => !o.disabled)
                  .slice(0, 40).map((o) => o.label.slice(0, 160)),
              }),
          });
          refs.set(id, { element: el, label: name, kind });
        }
        // Keep the structured receipt inside the browser snapshot tool’s response budget.
        while (controls.length && JSON.stringify(controls).length > 5200) {
          controls.pop();
        }
        d.__triggerfishControls = refs;
        return {
          url: d.URL,
          text: (d.body?.innerText ?? "").slice(0, 1600),
          controls,
        };
      },
      label,
      crypto.randomUUID(),
    );
  } finally {
    await label.dispose();
    await doc.dispose();
  }
}

export async function actOnObservedControl(
  page: Page,
  id: string,
  action: DescribedAction,
  current: () => boolean,
) {
  const doc = await isolatedMainDocument(page);
  const label = await doc.evaluateHandle(controlLabelFactory);
  try {
    const handle = await doc.evaluateHandle(
      (document, id, kind, getLabel) => {
        const entries = (document as ObservedDocument).__triggerfishControls;
        const record = entries?.get(id);
        if (
          !record || record.kind !== kind || !record.element.isConnected ||
          record.element.matches(":disabled") ||
          getLabel(record.element) !== record.label ||
          !record.element.checkVisibility({
            checkOpacity: true,
            checkVisibilityCSS: true,
          })
        ) return null;
        entries!.delete(id);
        return record.element;
      },
      id,
      action.kind,
      label,
    );
    try {
      const el = handle.asElement() as ElementHandle<HTMLElement> | null;
      if (!el || !current()) {
        throw new BrowserCommandRefused("The chosen control changed.");
      }
      if (action.kind === "click") {
        await clickMainElement(page, el, () => {
          if (!current()) {
            throw new BrowserCommandRefused("Browser authority changed.");
          }
        });
      } else if (action.kind === "type") {
        await el.type(action.value);
      } else {
        const value = await el.evaluate((node, label) => {
          if (!(node instanceof HTMLSelectElement)) return;
          const matches = Array.from(node.options).filter((o) =>
            !o.disabled && o.label === label
          );
          return matches.length === 1 ? matches[0].value : undefined;
        }, action.value);
        if (
          value === undefined || !current() ||
          !(await el.select(value)).includes(value)
        ) throw new BrowserCommandRefused("Unavailable option.");
      }
    } finally {
      await handle.dispose();
    }
  } finally {
    await label.dispose();
    await doc.dispose();
  }
}
