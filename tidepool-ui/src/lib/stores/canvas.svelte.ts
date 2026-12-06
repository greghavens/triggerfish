import type { CanvasRender, ChatEvent } from "../types.js";
import type { CanvasSnapshotMessage } from "../../../../src/tools/tidepool/canvas_protocol.ts";
import { onTopic, send } from "./websocket.svelte.js";

export class ChatCanvas {
  renders: CanvasRender[] = $state([]);
  widthPercent = $state(50);
  activeId = $state("");
  visible = $state(false);
  current = $derived(this.renders.find((render) => render.id === this.activeId)?.payload ?? null);

  show(id: string) {
    this.activeId = id;
    this.visible = true;
  }

  remove(chatId: string, outputId: string) {
    send({topic: chatId === "owner" ? "canvas" : "chats", chatId, action:"delete_output", outputId});
  }

  receive(event: ChatEvent) {
    switch (event.type) {
      case "canvas_snapshot":
        this.restore(event.outputs as CanvasSnapshotMessage["outputs"]);
        break;
      case "canvas_render_component":
      case "canvas_render_html":
      case "canvas_render_file": {
        if (this.renders.some((render) => render.id === event.id)) break;
        this.renders = [...this.renders, { id: event.id, label: event.label, payload: event }].slice(-50);
        this.show(event.id);
        this.widthPercent = event.widthPercent || 50;
        this.visible = event.widthPercent !== 0;
        break;
      }
      case "canvas_replace": {
        const output = event.output;
        this.renders = this.renders.map(render => render.id === output.id
          ? { id: output.id, label: output.label, payload: output }
          : render);
        break;
      }
      case "canvas_remove":
        this.renders = this.renders.filter(render => render.id !== event.outputId);
        if (this.activeId === event.outputId) {
          this.activeId = this.renders.at(-1)?.id ?? "";
          if (!this.activeId) this.visible = false;
        }
        break;
      case "canvas_resize":
        if (event.widthPercent > 0) this.widthPercent = event.widthPercent;
        this.visible = event.widthPercent > 0;
        break;
      case "canvas_update": {
        const component = this.renders.findLast((render) => render.payload.type === "canvas_render_component");
        if (component) component.payload = { ...component.payload, tree: event.tree };
        break;
      }
      case "canvas_clear":
        this.renders = [];
        this.activeId = "";
        this.visible = false;
        break;
    }
  }

  restore(events: readonly ChatEvent[]) {
    const previous = this.current;
    const latest = this.renders.at(-1)?.id;
    const visible = this.visible;
    const width = this.widthPercent;
    this.receive({ type: "canvas_clear" });
    for (const event of events) this.receive(event);
    if (previous && this.renders.at(-1)?.id === latest &&
      this.renders.some((render) => render.id === previous.id && render.payload.widthPercent === previous.widthPercent)) {
      this.activeId = previous.id;
      this.widthPercent = width;
      this.visible = visible;
    }
  }
}

const canvases = new Map<string, ChatCanvas>();
export function chatCanvas(id: string): ChatCanvas {
  let canvas = canvases.get(id);
  if (!canvas) {
    canvas = new ChatCanvas();
    canvases.set(id, canvas);
  }
  return canvas;
}

onTopic("chat", (event) => {
  if (typeof event.type === "string" && event.type.startsWith("canvas_")) chatCanvas("owner").receive(event as ChatEvent);
});
