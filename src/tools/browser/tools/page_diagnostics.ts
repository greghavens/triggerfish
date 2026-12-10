/**
 * Browser-generated network timing for a single committed document.
 * @module
 */

import type { CDPSession } from "puppeteer-core";
import type { ToolExecutionContext } from "../../../core/types/tool.ts";
import { BrowserCommandRefused } from "./page_interactions.ts";

type Entry = {
  id: string;
  method: string;
  type: string;
  state: "pending" | "finished" | "failed";
  status?: number;
  durationMs?: number;
};
type TraceEvent = {
  name: string;
  cat: string;
  ph: "X";
  ts: number;
  dur: number;
  pid: 1;
  tid: 1;
  args?: { status?: number; state: Entry["state"]; method: string };
};
const capacity = 128;
const resourceTypes = new Set([
  "Document",
  "Stylesheet",
  "Image",
  "Media",
  "Font",
  "Script",
  "XHR",
  "Fetch",
  "Manifest",
]);
const methods = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
]);
function refuse(): never {
  throw new BrowserCommandRefused(
    "Diagnostics are unavailable for this document.",
  );
}
export function isPageDiagnostic(name: string) {
  return name === "browser_requests" || name === "browser_request" ||
    name === "browser_tracing_start" || name === "browser_tracing_stop";
}

export function observePageDiagnostics(
  client: CDPSession,
  permits: (url: string) => boolean,
) {
  let loader = "", frame = "", url = "", version = 0;
  const entries = new Map<string, { entry: Entry; start: number }>();
  let trace: {
    events: TraceEvent[];
    dropped: number;
    current: () => boolean;
    scope: object;
    started: number;
  } | undefined;

  function clear() {
    version++;
    entries.clear();
    trace = undefined;
  }
  function commit(id: string, loaderId: string, href: string) {
    clear();
    frame = id;
    loader = loaderId;
    url = href;
  }
  client.on("Page.frameNavigated", ({ frame: f }) => {
    if (!f.parentId) commit(f.id, f.loaderId, f.url + (f.urlFragment ?? ""));
  });
  client.on("Page.navigatedWithinDocument", (event) => {
    if (event.frameId === frame) commit(frame, loader, event.url);
  });
  client.on("Inspector.targetCrashed", () => commit("", "", ""));
  client.on("Network.requestWillBeSent", (event) => {
    entries.delete(event.requestId);
    if (
      !loader || event.frameId !== frame || event.loaderId !== loader ||
      !permits(url)
    ) return;
    const source = URL.parse(event.request.url);
    if (
      !source || !["http:", "https:"].includes(source.protocol) ||
      source.origin !== URL.parse(url)?.origin || !permits(source.href)
    ) return;
    if (entries.size >= capacity) entries.delete(entries.keys().next().value!);
    entries.set(event.requestId, {
      entry: {
        id: crypto.randomUUID(),
        method: methods.has(event.request.method)
          ? event.request.method
          : "other",
        type: resourceTypes.has(event.type ?? "") ? event.type! : "Other",
        state: "pending",
      },
      start: performance.now(),
    });
  });
  client.on("Network.responseReceived", (event) => {
    const stored = entries.get(event.requestId);
    if (stored && event.frameId === frame && event.loaderId === loader) {
      stored.entry.status = Math.max(
        0,
        Math.min(999, Math.trunc(event.response.status)),
      );
    }
  });
  function record(
    name: string,
    category: string,
    start: number,
    args?: TraceEvent["args"],
  ) {
    if (!trace) return;
    if (!trace.current()) {
      trace = undefined;
      return;
    }
    if (start < trace.started) return;
    if (trace.events.length >= capacity) {
      trace.dropped++;
      return;
    }
    trace.events.push({
      name,
      cat: category,
      ph: "X",
      ts: Math.round((start - trace.started) * 1000),
      dur: Math.max(0, Math.round((performance.now() - start) * 1000)),
      tid: 1,
      pid: 1,
      ...(args && { args }),
    });
  }
  function finish(id: string, state: "finished" | "failed") {
    const item = entries.get(id);
    if (!item || item.entry.state !== "pending") return;
    item.entry.state = state;
    item.entry.durationMs = Math.max(
      0,
      Math.round(performance.now() - item.start),
    );
    record(item.entry.type, "network", item.start, {
      method: item.entry.method,
      state,
      status: item.entry.status,
    });
  }
  client.on(
    "Network.loadingFinished",
    (event) => finish(event.requestId, "finished"),
  );
  client.on(
    "Network.loadingFailed",
    (event) => finish(event.requestId, "failed"),
  );
  return {
    clear,
    initialize(id: string, loaderId: string, href: string) {
      if (!version) commit(id, loaderId, href);
    },
    action(name: string, start: number) {
      record(name, "browser", start);
    },
    run(
      name: string,
      input: Record<string, unknown>,
      context: ToolExecutionContext | undefined,
      source: () => boolean,
    ) {
      const stamp = version;
      if (
        name.startsWith("browser_tracing_") &&
        !context?.isBrowserSessionCurrent?.()
      ) return refuse();
      const current = () =>
        !!loader && version === stamp && !client.detached && source() &&
        permits(url);
      if (url !== input.url || !current()) return refuse();
      context?.bindResponseSource?.(current);
      if (name === "browser_requests") {
        return JSON.stringify({
          requests: Array.from(entries.values(), (item) => item.entry),
        });
      }
      if (name === "browser_request") {
        const item = [...entries.values()].find((item) =>
          item.entry.id === input.id
        );
        if (!item) return refuse();
        return JSON.stringify(item.entry);
      }
      if (name === "browser_tracing_start") {
        const owner = context?.isBrowserSessionCurrent;
        const scope = context?.browserSessionScope;
        if (!scope || !owner?.() || !context?.afterApprovedResponse) {
          return refuse();
        }
        if (trace && trace.current()) {
          throw new BrowserCommandRefused("A trace is already recording.");
        }
        const output = "Browser trace started.";
        context.afterApprovedResponse((approved) => {
          if (
            approved !== output || !owner() || !current() || trace?.current()
          ) {
            return Promise.reject(new BrowserCommandRefused());
          }
          trace = {
            scope,
            events: [],
            dropped: 0,
            started: performance.now(),
            current: () => owner() && current(),
          };
          return Promise.resolve();
        });
        return output;
      }
      const active = trace;
      if (
        !active || !active.current() || !context?.afterApprovedResponse ||
        active.scope !== context.browserSessionScope
      ) {
        return refuse();
      }
      context.bindResponseSource?.(active.current);
      context.bindResponseSource?.(context.isBrowserSessionCurrent!);
      const output = JSON.stringify({
        traceEvents: active.events,
        dropped: active.dropped,
        displayTimeUnit: "ms",
      });
      context.afterApprovedResponse((approved) => {
        if (approved === output && trace === active) trace = undefined;
        return Promise.resolve();
      });
      return output;
    },
  };
}
