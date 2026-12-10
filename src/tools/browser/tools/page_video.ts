/** @module tools/browser/tools/page_video */

import type { Page } from "puppeteer-core";
import type { ToolExecutionContext } from "../../../core/types/tool.ts";
import {
  BrowserCommandRefused,
  captureViewport,
  frameClient,
  ViewportTooLarge,
} from "./page_interactions.ts";
import { encodeBufferToBase64 } from "./tools_page.ts";
import {
  encodePageVideo,
  type VideoFrame,
  type VideoOverlay,
} from "./video_webm.ts";

const interval = 250;
const maxDuration = 30000;
const maxBytes = 8 * 1024 * 1024;
let recordings = 0;
type Position = "top-left" | "top-right" | "bottom-left" | "bottom-right";
interface Recording {
  name: string;
  scope: object;
  current: () => boolean;
  started: number;
  frames: VideoFrame[];
  size: number;
  limitedAt?: number;
  busy?: Promise<void>;
  stopping: boolean;
  timer?: ReturnType<typeof setTimeout>;
  expiry?: ReturnType<typeof setTimeout>;
  label?: { duration: number; position: Position };
  chapter?: { until: number; title: string; description?: string };
  action?: { until: number; name: string; box?: VideoOverlay["box"] };
}
function refuse(message = "The authorized recording is unavailable."): never {
  throw new BrowserCommandRefused(message);
}
function duration(value: unknown, fallback: number) {
  if (value === undefined) return fallback;
  if (
    typeof value !== "number" || !Number.isInteger(value) || value < interval ||
    value > 5000
  ) return refuse("Video duration must be 250–5000 milliseconds.");
  return value;
}
function label(value: unknown, max: number) {
  if (
    typeof value !== "string" || !value.trim() || value.length > max ||
    /\p{Cc}|\p{Cf}/u.test(value)
  ) return refuse("Invalid video label.");
  return value;
}
function renderedOverlay(record: Recording, now: number): VideoOverlay {
  if (record.chapter && now < record.chapter.until) {
    return {
      title: record.chapter.title,
      description: record.chapter.description,
    };
  }
  if (record.label && record.action && now < record.action.until) {
    return {
      action: record.action.name,
      box: record.action.box,
      position: record.label.position,
    };
  }
  return {};
}

// Multiple executors can wrap the same Puppeteer Page in a pooled browser.
const pageVideos = new WeakMap<Page, ReturnType<typeof managePageVideo>>();
export function createPageVideo(page: Page) {
  const shared = pageVideos.get(page);
  if (shared) return shared;
  const video = managePageVideo(page);
  pageVideos.set(page, video);
  return video;
}

function managePageVideo(page: Page) {
  let scopeEpoch = 0;
  let lastScope: object | undefined;
  function observeCaller(scope: object | undefined) {
    if (lastScope === scope) return;
    lastScope = scope;
    scopeEpoch++;
    clear();
  }
  let active: Recording | undefined;
  function clear(record = active) {
    if (!record || active !== record) return;
    clearTimeout(record.timer);
    clearTimeout(record.expiry);
    record.frames.length = 0;
    active = undefined;
    recordings--;
  }
  function check(record: Recording) {
    if (active !== record || !record.current()) {
      clear(record);
      refuse();
    }
  }
  async function capture(record: Recording) {
    check(record);
    const now = performance.now();
    const at = record.frames.length ? Math.round(now - record.started) : 0;
    if (at >= maxDuration || record.frames.length >= 125) return;
    if (record.limitedAt !== undefined) return;
    const overlay = renderedOverlay(record, now);
    let png;
    try {
      png = await captureViewport(page, () => check(record));
    } catch (error) {
      if (!(error instanceof ViewportTooLarge) || !record.frames.length) {
        throw error;
      }
    }
    if (!png || record.size + png.length > maxBytes) {
      record.limitedAt = at;
      return;
    }
    record.frames.push({ at, png, overlay });
    record.size += png.length;
  }
  function schedule(record: Recording) {
    clearTimeout(record.timer);
    if (
      active !== record || record.stopping || record.limitedAt !== undefined
    ) return;
    record.timer = setTimeout(() => {
      if (active !== record || record.stopping) return;
      record.busy = capture(record).catch(() => clear(record)).finally(() => {
        record.busy = undefined;
        if (performance.now() - record.started < maxDuration) schedule(record);
      });
    }, interval);
  }
  function stage(
    context: ToolExecutionContext | undefined,
    response: string,
    change: () => Promise<void> | void,
  ) {
    if (!context?.afterApprovedResponse) {
      return refuse("Video requires an owner tool dispatch.");
    }
    context.afterApprovedResponse(async (approved) => {
      if (
        approved !== response || context.signal?.aborted ||
        context.isDispatchCurrent?.() === false
      ) return refuse("Video confirmation changed before it could be applied.");
      await change();
    });
    return response;
  }
  return {
    clear,
    observeCaller,
    // Only a fixed tool name may appear in pixels; arguments, selectors and
    // credentials are never copied into action badges.
    async noteAction(
      name: string,
      args: Record<string, unknown>,
      current: () => boolean,
    ) {
      const record = active;
      if (!record?.label || record.stopping || !record.current()) return;
      if (
        !/^browser_(click|dblclick|hover|check|uncheck|drag|drop|upload|fill|type|press|keydown|keyup|mousedown|mousemove|mouseup|mousewheel|select|scroll|highlight|resize|dialog_accept|dialog_dismiss)$/
          .test(name)
      ) return;
      const selector = args.selector ?? args.target;
      let box: VideoOverlay["box"];
      if (
        typeof selector === "string" && selector.length <= 4096 && current()
      ) {
        try {
          const client = frameClient(page.mainFrame());
          const { root } = await client.send("DOM.getDocument", { depth: 0 });
          if (!current() || !record.current()) return;
          const { nodeId } = await client.send("DOM.querySelector", {
            nodeId: root.nodeId,
            selector,
          });
          if (nodeId && current() && record.current()) {
            const [{ model }, { cssVisualViewport: vp }] = await Promise.all([
              client.send("DOM.getBoxModel", { nodeId }),
              client.send("Page.getLayoutMetrics"),
            ]);
            const xs = model.border.filter((_, i) => i % 2 === 0),
              ys = model.border.filter((_, i) => i % 2 !== 0);
            const left = Math.max(0, Math.min(...xs)) / vp.clientWidth,
              top = Math.max(0, Math.min(...ys)) / vp.clientHeight;
            const right = Math.min(1, Math.max(...xs) / vp.clientWidth),
              bottom = Math.min(1, Math.max(...ys) / vp.clientHeight);
            if (right > left && bottom > top) {
              box = {
                x: left,
                y: top,
                width: right - left,
                height: bottom - top,
              };
            }
          }
        } catch {
          /* A successful action may have removed its target. Keep the fixed action label. */
        }
      }
      if (
        active !== record || !record.current() || !current() || !record.label
      ) return;
      record.action = {
        box,
        name: name.slice(8).replaceAll("_", " "),
        until: performance.now() + record.label.duration,
      };
    },
    async run(
      name: string,
      args: Record<string, unknown>,
      context: ToolExecutionContext | undefined,
      source: () => boolean,
    ) {
      if (active && !active.current()) clear();
      const caller = context?.isBrowserSessionCurrent;
      const scope = context?.browserSessionScope;
      if (!caller?.() || !scope || !context?.bindResponseSource) {
        return refuse();
      }
      context.bindResponseSource(caller);
      if (name === "browser_video_start") {
        const owner = context?.isBrowserSessionCurrent;
        if (
          !owner?.() || !context?.bindResponseSource || !source() || active ||
          recordings >= 4
        ) return refuse("Video is unavailable or already recording.");
        const filename = args.filename === undefined
          ? "recording.webm"
          : args.filename;
        if (
          typeof filename !== "string" ||
          !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}\.webm$/.test(filename)
        ) {
          return refuse(
            "Use a .webm basename with letters, digits, hyphens or underscores.",
          );
        }
        let generation = scopeEpoch;
        const current = () => generation === scopeEpoch && owner() && source();
        context.bindResponseSource(current);
        return stage(context, "Recording started.", async () => {
          if (!current() || active || recordings >= 4) return refuse();
          observeCaller(scope);
          generation = scopeEpoch;
          const record: Recording = {
            name: filename,
            scope,
            current,
            started: performance.now(),
            frames: [],
            size: 0,
            stopping: true,
          };
          active = record;
          recordings++;
          record.expiry = setTimeout(() => clear(record), maxDuration + 30000);
          try {
            await capture(record);
            record.stopping = false;
            schedule(record);
          } catch (error) {
            clear(record);
            throw error;
          }
        });
      }
      const record = active;
      if (
        !record || record.scope !== scope || !context?.bindResponseSource ||
        !context.afterApprovedResponse
      ) return refuse();
      check(record);
      context.bindResponseSource(record.current);
      if (name === "browser_video_stop") {
        if (record.stopping) return refuse();
        record.stopping = true;
        clearTimeout(record.timer);
        try {
          await record.busy;
          check(record);
          const dispatchCheck = () => {
            check(record);
            if (
              !source() || context.signal?.aborted ||
              context.isDispatchCurrent?.() === false
            ) refuse();
          };
          dispatchCheck();
          await capture(record);
          dispatchCheck();
          const end = Math.min(
            maxDuration,
            Math.max(interval, Math.round(performance.now() - record.started)),
          );
          const movie = await encodePageVideo(
            page,
            record.frames,
            record.limitedAt ?? end,
            dispatchCheck,
          );
          dispatchCheck();
          const response = JSON.stringify({
            mimeType: "video/webm",
            filename: record.name,
            encoding: "base64",
            durationMs: movie.duration,
            limited: record.limitedAt !== undefined || movie.limited,
            byteLength: movie.bytes.length,
            data: encodeBufferToBase64(movie.bytes),
          });
          return stage(context, response, () => clear(record));
        } finally {
          record.stopping = false;
          if (performance.now() - record.started < maxDuration) {
            schedule(record);
          }
        }
      }
      if (
        record.stopping || record.limitedAt !== undefined ||
        performance.now() - record.started >= maxDuration
      ) {
        return refuse(
          "This recording has finished. Use browser_video_stop to retrieve it.",
        );
      }
      if (name === "browser_video_chapter") {
        const title = label(args.title, 100);
        const description = args.description === undefined
          ? undefined
          : label(args.description, 200);
        const ms = duration(args.duration, 2000);
        return stage(context, "Chapter displayed.", async () => {
          check(record);
          if (record.stopping) return refuse();
          if (performance.now() - record.started + ms > maxDuration) {
            return refuse("Chapter exceeds the remaining recording time.");
          }
          record.stopping = true;
          record.chapter = {
            title,
            description,
            until: performance.now() + ms,
          };
          // Hold the card for its requested duration, including when the next
          // operator action is stop. The first frame guarantees short cards.
          await record.busy;
          clearTimeout(record.timer);
          try {
            await capture(record);
            await new Promise<void>((resolve) => setTimeout(resolve, ms));
            check(record);
          } finally {
            record.chapter = undefined;
            record.stopping = false;
            schedule(record);
          }
        });
      }
      if (name === "browser_video_show_actions") {
        const ms = duration(args.duration, 600),
          p = args.position ?? "top-right";
        if (
          p !== "top-left" && p !== "top-right" && p !== "bottom-left" &&
          p !== "bottom-right"
        ) return refuse("Invalid video action position.");
        return stage(context, "Action labels enabled.", () => {
          check(record);
          record.label = { duration: ms, position: p };
        });
      }
      if (name === "browser_video_hide_actions") {
        return stage(context, "Action labels hidden.", () => {
          check(record);
          record.label = undefined;
          record.action = undefined;
        });
      }
      return refuse();
    },
  };
}
