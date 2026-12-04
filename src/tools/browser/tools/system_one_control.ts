/// <reference lib="dom" />
import { isolatedMainDocument } from "./page_projections.ts";
import type { ElementHandle, Page } from "puppeteer-core";
import type { AskSystemOne } from "../../../core/types/system_one.ts";
import {
  BrowserCommandRefused,
  clickMainElement,
} from "./page_interactions.ts";

export type DescribedAction = { kind: "click" } | {
  kind: "type" | "select";
  value: string;
};

/** Select one visible control by its label and retain its DOM identity through the action. */
export async function actOnDescribedControl(
  page: Page,
  action: DescribedAction,
  target: string,
  ask: AskSystemOne,
  current: () => boolean,
) {
  const selector = action.kind === "select"
    ? "select"
    : action.kind === "type"
    ? 'textarea, input:not([type]), input:is([type="text"],[type="email"],[type="tel"],[type="search"],[type="url"],[type="password"],[type="number"]), [contenteditable="true"]'
    : 'a[href], button, [role="button"], [role="link"], input[type="submit"], input[type="button"]';
  const doc = await isolatedMainDocument(page);
  const elements = await doc.evaluateHandle(
    (doc, selector) =>
      Array.from(doc.querySelectorAll<HTMLElement>(selector)).filter((el) =>
        !el.matches(":disabled") &&
        !el.closest('[aria-hidden="true"],[aria-disabled="true"]') &&
        el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
      ).slice(0, 63),
    selector,
  ).finally(() => doc.dispose());
  const label = (el: HTMLElement) => {
    const field = el instanceof HTMLInputElement ||
      el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement;
    const isButton = el instanceof HTMLInputElement &&
      ["button", "submit"].includes(el.type);
    return (el.getAttribute("aria-label") ||
      (field && el.labels?.[0]?.innerText) ||
      (isButton && el.value) ||
      (!field && !el.isContentEditable && el.innerText) ||
      el.getAttribute("placeholder") || el.getAttribute("title") || "").trim()
      .slice(0, 160);
  };
  const handles = await elements.getProperties();
  try {
    const candidates = new Map<
      string,
      { label: string; element: ElementHandle<HTMLElement> }
    >();
    await Promise.all([...handles].map(async ([id, handle]) => {
      const element = handle.asElement() as ElementHandle<HTMLElement> | null;
      if (!element) return;
      const text = await element.evaluate(label);
      if (text) candidates.set("e" + id, { label: text, element });
    }));
    if (!current() || !candidates.size) {
      throw new BrowserCommandRefused("No current browser targets.");
    }
    const { answers } = await ask({ target }, {
      target: {
        type: "choice",
        instructions:
          "Select the control whose visible label matches the requested target. Select none if absent or ambiguous.",
        criteria: {
          ...Object.fromEntries(
            [...candidates].map(([id, c]) => [id, c.label]),
          ),
          none: "No unambiguous match",
        },
      },
    });
    const answer = answers.target;
    const match = answer && "choice" in answer && answer.confidence >= 0.7
      ? candidates.get(answer.choice)
      : undefined;
    if (
      !match || !current() ||
      await match.element.evaluate(label) !== match.label || !current()
    ) {
      throw new BrowserCommandRefused(
        "No current, unambiguous browser target.",
      );
    }
    if (action.kind === "type") {
      await match.element.type(action.value);
      return;
    }
    if (action.kind === "select") {
      const values = await match.element.select(action.value);
      if (!values.includes(action.value)) {
        throw new BrowserCommandRefused("Unavailable option");
      }
      return;
    }
    await clickMainElement(page, match.element, () => {
      if (!current()) {
        throw new BrowserCommandRefused("Browser authority changed.");
      }
    });
  } finally {
    await Promise.all(
      [...handles.values(), elements].map((handle) => handle.dispose()),
    );
  }
}
