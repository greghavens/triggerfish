import type { StorageProvider } from "../../../core/storage/provider.ts";
import {
  type CanvasMessage,
  createTidepoolToolExecutor,
  createTidePoolTools,
} from "../../../tools/tidepool/mod.ts";

type Render = Extract<CanvasMessage, { id: string }>;

/** Keep named-chat renders on the same authenticated subscription as its messages. */
export function namedChatCanvas(
  storage: StorageProvider,
  id: string,
  publish: (event: CanvasMessage) => void,
  confirm: (renderId: string) => Promise<boolean>,
) {
  const key = "tidepool:canvas:" + id;
  async function read(): Promise<Render[]> {
    const saved = await storage.get(key);
    return saved ? JSON.parse(saved) : [];
  }
  return {
    read,
    async execute(
      name: string,
      input: Record<string, unknown>,
      current: () => boolean,
    ) {
      const renders = await read();
      if (!current()) return "Error: Chat closed.";
      const lastTree = renders.findLast((event) =>
        event.type === "canvas_render_component"
      );
      async function deliver(event: CanvasMessage): Promise<boolean> {
        if (event.type === "canvas_clear") {
          await storage.delete(key);
        } else {
          if (event.type === "canvas_update") {
            if (lastTree) {
              renders[renders.indexOf(lastTree)] = {
                ...lastTree,
                tree: event.tree,
              };
            }
          } else if (event.type === "canvas_resize") {
            const last = renders.at(-1);
            if (last) {
              renders[renders.length - 1] = {
                ...last,
                widthPercent: event.widthPercent,
              };
            }
          } else renders.push(event);
          await storage.set(key, JSON.stringify(renders.slice(-50)));
        }
        if (!current()) return false;
        const displayed = "id" in event ? confirm(event.id) : false;
        publish(event);
        return displayed;
      }

      let delivery: Promise<boolean> | undefined;
      const tools = createTidePoolTools({
        sendCanvas(event) {
          delivery = deliver(event);
        },
        waitForCanvasDisplay: () => delivery ?? Promise.resolve(false),
      }, lastTree?.tree);
      const result = await createTidepoolToolExecutor(() => tools)(name, input);
      await delivery;
      return current()
        ? result ?? "Error: Unknown Canvas tool."
        : "Error: Chat closed.";
    },
  };
}
