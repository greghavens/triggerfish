/** @module tools/browser/executor/page_command_defs */

import { BROWSER_PREFERENCES } from "../../../core/security/browser_preferences.ts";
import type { ToolDefinition } from "../../../core/types/tool.ts";
import type { BrowserPageCommand } from "../../../core/security/browser_page_commands.ts";

const string = (description: string) => ({
  type: "string",
  description,
  required: true,
});
const number = (description: string) => ({
  type: "number",
  description,
  required: true,
});
const selector = string("CSS selector of an element in the main document");
const url = string("Exact current HTTP(S) page URL");
const destination = string(
  "Exact HTTP(S) URL of the adjacent browser history entry",
);
const key = string(
  "A printable character, Shift, Enter, Tab, Escape, Backspace, Delete, Space, arrow, Home, End or PageUp/PageDown",
);
const button = {
  type: "string",
  description: "Mouse button (default left)",
  enum: ["left", "middle", "right"],
};
const text = string("Plain text");
type Spec = { description: string; parameters: ToolDefinition["parameters"] };

const cookieKey = {
  type: "string",
  description: "UI preference",
  enum: ["theme", "language"],
  required: true,
};
const cookieSource = {
  type: "string",
  description:
    "Read Triggerfish-managed preferences (default) or recognized visible site preferences.",
  enum: ["managed", "site"],
};
const workspaceFiles = {
  path: { type: "string", description: "One workspace-relative file path" },
  paths: {
    type: "array",
    items: { type: "string" },
    description:
      "Up to eight workspace-relative file paths, at most 2 MiB combined",
  },
};
const preferenceKey = {
  ...string("UI preference name"),
  enum: Object.keys(BROWSER_PREFERENCES),
};
const preferenceValue = {
  ...string("Value supported for this preference"),
  enum: Object.values(BROWSER_PREFERENCES).flat(),
};
const deletedKey = string(
  "Exact storage key to remove without reading its value",
);
const specs: Record<BrowserPageCommand, Spec> = {
  browser_tab_new: {
    description: "Create and select a private managed tab at an allowed URL.",
    parameters: { url: string("HTTP(S) URL to open") },
  },
  browser_tab_list: {
    description: "List local managed tab IDs and the selected ID.",
    parameters: {},
  },
  browser_tab_select: {
    description: "Select a managed tab at its exact current URL.",
    parameters: { url, tab: string("Managed tab ID") },
  },
  browser_tab_close: {
    description: "Close a managed tab by its opaque session ID.",
    parameters: {
      url: { ...url, required: false },
      tab: string("Managed tab ID"),
    },
  },
  browser_dialog_accept: {
    description:
      "Accept a pending JavaScript dialog from the current page. Supply a selector to click and accept its dialog in this call.",
    parameters: {
      url,
      selector: { ...selector, required: false },
      text: { ...text, required: false },
    },
  },
  browser_dialog_dismiss: {
    description:
      "Dismiss a pending JavaScript dialog from the current page. Supply a selector to click and dismiss its dialog in this call.",
    parameters: { url, selector: { ...selector, required: false } },
  },
  browser_check: {
    description: "Check an enabled checkbox.",
    parameters: { url, selector },
  },
  browser_uncheck: {
    description: "Uncheck an enabled checkbox.",
    parameters: { url, selector },
  },
  browser_dblclick: {
    description: "Double-click an element.",
    parameters: { url, selector },
  },
  browser_hover: {
    description: "Move the pointer over an element.",
    parameters: { url, selector },
  },
  browser_drag: {
    description:
      "Drag a page element onto another element on the same page and release it.",
    parameters: { url, source: selector, target: selector },
  },
  browser_drop: {
    description:
      "Drop plain text or authorized workspace files onto a main-document element. Supply one of text, path, or paths.",
    parameters: {
      url,
      selector,
      text: { ...text, required: false },
      ...workspaceFiles,
    },
  },
  browser_upload: {
    description:
      "Assign authorized workspace files to a selected main-document file input. Supply path or paths.",
    parameters: {
      url,
      selector: {
        ...selector,
        description:
          "Simple ID, class, tag or input[type=file] for the target file control",
      },
      ...workspaceFiles,
    },
  },
  browser_fill: {
    description: "Replace the value of a text control.",
    parameters: {
      url,
      selector,
      text,
      submit: {
        type: "boolean",
        description: "Press Enter in the filled control",
      },
    },
  },
  browser_press: {
    description: "Press and release a page key on the focused element.",
    parameters: { url, key },
  },
  browser_keydown: {
    description: "Hold down a page key.",
    parameters: { url, key },
  },
  browser_keyup: {
    description: "Release a held page key.",
    parameters: { url, key },
  },
  browser_mousedown: {
    description: "Press a mouse button at the current page pointer position.",
    parameters: { url, button },
  },
  browser_mousemove: {
    description: "Move the page pointer to viewport coordinates.",
    parameters: {
      url,
      x: number("Viewport X coordinate in CSS pixels"),
      y: number("Viewport Y coordinate in CSS pixels"),
    },
  },
  browser_mouseup: {
    description: "Release a mouse button at the current page pointer position.",
    parameters: { url, button },
  },
  browser_mousewheel: {
    description: "Scroll at the page pointer position with a wheel event.",
    parameters: {
      url,
      deltaX: number("Horizontal scroll in CSS pixels"),
      deltaY: number("Vertical scroll in CSS pixels"),
    },
  },
  browser_resume: {
    description:
      "Continue paused JavaScript execution in the selected managed page.",
    parameters: { url },
  },
  browser_reload: {
    description: "Reload the current page.",
    parameters: { url },
  },
  browser_go_back: {
    description:
      "Navigate to the preceding history entry after verifying its destination.",
    parameters: { url: destination },
  },
  browser_go_forward: {
    description:
      "Navigate to the following history entry after verifying its destination.",
    parameters: { url: destination },
  },
  browser_resize: {
    description: "Resize the managed page viewport.",
    parameters: {
      url,
      width: number("Width in CSS pixels (1–4096)"),
      height: number("Height in CSS pixels (1–4096)"),
    },
  },
  browser_state_save: {
    description:
      "Read an origin-bound preference snapshot and last load outcomes for the current HTTPS document. Includes finite theme/language values from local storage, session storage and managed preference cookies. Set mode to auth to export the reusable authentication state (cookies, local storage and session storage).",
    parameters: {
      url,
      mode: {
        type: "string",
        enum: ["preferences", "auth"],
        description: "Snapshot kind (default preferences)",
      },
    },
  },
  browser_state_load: {
    description:
      "Merge the supplied snapshot for this HTTPS origin. Omitted keys stay intact. A preferences snapshot (version 1) updates approved theme/language values; an auth snapshot (version 2) restores the exported cookies, local storage and session storage. Use browser_state_save for verified per-store outcomes and current values.",
    parameters: {
      url,
      state: {
        type: "object",
        required: true,
        description:
          "The state object returned by browser_state_save. Version 1 holds localstorage, sessionstorage and cookies preferences; version 2 holds the full auth arrays and stores.",
      },
    },
  },
  browser_cookie_get: {
    description:
      "Read one finite host-only UI preference on the current HTTPS origin.",
    parameters: { url, key: cookieKey, source: cookieSource },
  },
  browser_cookie_list: {
    description:
      "Read recognized host-only theme and language preferences on the current HTTPS origin.",
    parameters: { url, source: cookieSource },
  },
  browser_cookie_set: {
    description:
      "Set a specific Triggerfish-managed Secure host-only UI preference for the current HTTPS origin.",
    parameters: {
      url,
      key: cookieKey,
      value: string("Allowed theme or language value"),
    },
  },
  browser_cookie_delete: {
    description:
      "Delete one Triggerfish-managed UI preference for this HTTPS origin.",
    parameters: { url, key: cookieKey },
  },
  browser_cookie_clear: {
    description:
      "Clear this HTTPS origin’s two Triggerfish-managed UI preference cookies.",
    parameters: { url },
  },
  browser_eval: {
    description:
      "Read one listed page or visible element projection in the selected document, or evaluate a caller-supplied JavaScript expression in the isolated page realm. Element projections take a single ID, class or tag selector. Supply exactly one of expression or script.",
    parameters: {
      url,
      expression: {
        type: "string",
        description:
          "One supported page or element projection expression (for example document.title or el => el.id).",
      },
      script: {
        type: "string",
        description:
          "Caller-supplied JavaScript expression or element function evaluated in the isolated page realm. Returns a bounded JSON value.",
      },
      selector: { ...selector, required: false },
    },
  },
  browser_run_code: {
    description:
      "Run a caller-supplied Playwright-style routine against the managed page, or read the title, current URL without query or fragment, or viewport size using a supported async page expression. Supply exactly one of code, script or file.",
    parameters: {
      url,
      code: {
        type: "string",
        description:
          "Async page expression for page.title(), page.url() or page.viewportSize().",
      },
      script: {
        type: "string",
        description:
          "Caller-supplied async page routine, for example async page => { return await page.title(); }.",
      },
      file: {
        type: "string",
        description:
          "Workspace-relative JavaScript file containing the routine.",
      },
    },
  },
  browser_highlight: {
    description: "Show or remove an outline on an element.",
    parameters: {
      url,
      selector: {
        ...selector,
        description: "One simple ID, class or tag of a visible element",
        required: false,
      },
      hide: {
        type: "boolean",
        description:
          "Remove this outline, or all managed outlines when selector is omitted",
      },
      style: {
        type: "string",
        description:
          "Outline format such as outline: 3px dashed red. Width 1–6px; solid, dashed or dotted; red, blue, green, orange, purple, black, white, yellow or #2574ef.",
      },
    },
  },
  browser_requests: {
    description:
      "List same-origin requests observed in this document, with ID, method, resource type, status and elapsed time.",
    parameters: { url },
  },
  browser_request: {
    description:
      "Inspect timing and status for one request in the current document.",
    parameters: { url, id: string("Request ID returned by browser_requests") },
  },
  browser_tracing_start: {
    description:
      "Start recording browser actions and network timing for the selected document.",
    parameters: { url },
  },
  browser_tracing_stop: {
    description:
      "Stop the active document trace and return its Chrome trace-event JSON.",
    parameters: { url },
  },
  browser_route: {
    description:
      "Intercept same-origin requests in the selected document. Block image, media or font requests, optionally with a 4xx or 5xx status, or replace a matching API response with the supplied body and content type.",
    parameters: {
      url,
      pattern: string("Path glob beginning with / or **/"),
      status: { ...number("HTTP status"), required: false },
      body: {
        type: "string",
        description:
          "Replacement response body (up to 64 KiB). When supplied, the rule matches any same-origin request instead of only static assets.",
      },
      content_type: {
        type: "string",
        description:
          "Replacement response content type (default application/json)",
      },
    },
  },
  browser_route_list: {
    description: "List active asset failure rules for the selected document.",
    parameters: { url },
  },
  browser_unroute: {
    description:
      "Remove a matching document asset rule, or remove all its rules.",
    parameters: {
      url,
      pattern: { ...string("Exact registered path glob"), required: false },
    },
  },
  browser_console: {
    description:
      "Read recent console messages from the current main document. Returns up to 32 messages with up to 512 characters each.",
    parameters: {
      url,
      level: {
        type: "string",
        enum: ["debug", "info", "warning", "error"],
        description: "Minimum severity (default info)",
      },
    },
  },
  browser_localstorage_get: {
    description:
      "Read a supported UI preference for this origin in the managed profile.",
    parameters: { url, key: preferenceKey },
  },
  browser_localstorage_list: {
    description:
      "List supported UI preferences for this origin in the managed profile.",
    parameters: { url },
  },
  browser_localstorage_set: {
    description:
      "Set a supported UI preference for this origin in the managed profile.",
    parameters: { url, key: preferenceKey, value: preferenceValue },
  },
  browser_localstorage_delete: {
    description:
      "Remove one exact storage key from this origin in the managed profile.",
    parameters: { url, key: deletedKey },
  },
  browser_localstorage_clear: {
    description:
      "Clear all localStorage keys for this origin in the managed profile.",
    parameters: { url },
  },
  browser_sessionstorage_get: {
    description:
      "Read a supported UI preference for this origin in the selected tab.",
    parameters: { url, key: preferenceKey },
  },
  browser_sessionstorage_list: {
    description:
      "List supported UI preferences for this origin in the selected tab.",
    parameters: { url },
  },
  browser_sessionstorage_set: {
    description:
      "Set a supported UI preference for this origin in the selected tab.",
    parameters: { url, key: preferenceKey, value: preferenceValue },
  },
  browser_sessionstorage_delete: {
    description:
      "Remove one exact storage key from this origin in the selected tab.",
    parameters: { url, key: deletedKey },
  },
  browser_sessionstorage_clear: {
    description:
      "Clear all sessionStorage keys for this origin in the selected tab.",
    parameters: { url },
  },
  browser_find: {
    description:
      "Find visible lines containing text or matching a bounded RE2 expression (supports /pattern/i).",
    parameters: {
      url,
      text,
      regex: {
        type: "boolean",
        description: "Treat text as an RE2 expression",
      },
    },
  },
  browser_generate_locator: {
    description: "Generate a unique CSS locator for an element.",
    parameters: { url, selector },
  },
  browser_pdf: {
    description: "Print the current page to a PDF and return its base64 bytes.",
    parameters: {
      url,
      filename: {
        type: "string",
        description: "Suggested PDF download basename",
      },
    },
  },
  browser_video_start: {
    description:
      "Start a 4 fps recording of this managed document. Up to 30 seconds. The filename is a suggested WebM download name.",
    parameters: {
      url,
      filename: { type: "string", description: "Optional .webm basename" },
    },
  },
  browser_video_stop: {
    description:
      "Finish the recording and return its playable base64 WebM bytes.",
    parameters: { url },
  },
  browser_video_chapter: {
    description:
      "Display a timed chapter title and optional description in the video.",
    parameters: {
      url,
      title: string("Chapter title (up to 100 characters)"),
      description: {
        type: "string",
        description: "Chapter description (up to 200 characters)",
      },
      duration: {
        type: "number",
        description: "Milliseconds (250–5000, default 2000)",
      },
    },
  },
  browser_video_show_actions: {
    description:
      "Show the names of subsequent managed browser actions in the video.",
    parameters: {
      url,
      duration: {
        type: "number",
        description: "Milliseconds per label (250–5000, default 600)",
      },
      position: {
        type: "string",
        description: "Position (default top-right)",
        enum: ["top-left", "top-right", "bottom-left", "bottom-right"],
      },
    },
  },
  browser_video_hide_actions: {
    description: "Hide action labels in the video.",
    parameters: { url },
  },
  browser_show_annotate: {
    description:
      "Show the owner this managed viewport for design feedback. Returns the annotated PNG, region crops and the owner’s notes.",
    parameters: { url },
  },
  browser_screenshot: {
    description:
      "Return a PNG of the managed viewport or visible portion of an element.",
    parameters: {
      url,
      selector: {
        type: "string",
        description: "One visible element ID, class or tag",
      },
      hires: {
        type: "boolean",
        description: "Capture at twice the CSS resolution",
      },
      filename: {
        type: "string",
        description: "Suggested PNG download basename",
      },
    },
  },
};

export function hasSupportedPageArguments(
  name: BrowserPageCommand,
  input: Record<string, unknown>,
): boolean {
  const parameters = specs[name].parameters;
  return Object.keys(input).every((key) => Object.hasOwn(parameters, key)) &&
    Object.entries(parameters).every(([key, field]) =>
      !field.required || Object.hasOwn(input, key)
    );
}

export function buildPageCommandDefinitions(): readonly ToolDefinition[] {
  return Object.entries(specs).map(([name, spec]) => ({ name, ...spec }));
}
