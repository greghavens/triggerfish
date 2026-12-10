/**
 * Publishes chat output to its named Tidepool canvas.
 *
 * @module
 */

import type { StorageProvider } from "../../../core/storage/provider.ts";
import {
  canFlowTo,
  type ClassificationLevel,
} from "../../../core/types/classification.ts";
import {
  applyCanvasMessage,
  changeCanvasOutput,
  loadCanvasWorkspace,
} from "../../../tools/tidepool/canvas_workspace.ts";
import {
  type CanvasMessage,
  createTidepoolToolExecutor,
  createTidePoolTools,
  type TidePoolTools,
} from "../../../tools/tidepool/mod.ts";

export function namedChatCanvas(
  storage: StorageProvider,
  id: string,
  publish: (event: CanvasMessage) => void,
  confirm: (renderId: string) => Promise<boolean>,
) {
  const key = "tidepool:canvas:" + id;
  const load = async () => loadCanvasWorkspace(await storage.get(key));
  return {
    read: (taint: ClassificationLevel) =>
      navigator.locks.request(
        key,
        async () =>
          (await load()).active.filter((item) =>
            canFlowTo(item.taint ?? "PUBLIC", taint)
          ).map((item) => item.message),
      ),
    async execute(
      name: string,
      input: Record<string, unknown>,
      current: () => boolean,
      taint: ClassificationLevel = "PUBLIC",
      saveStl?: TidePoolTools["saveStl"],
    ) {
      const { result } = await navigator.locks.request(key, async () => {
        const workspace = await load();
        if (!current()) return { result: "Error: Chat closed." };
        const published = Promise.withResolvers<void>();
        async function deliver(event: CanvasMessage) {
          try {
            await storage.set(key, JSON.stringify(workspace));
            if (!current()) return false;
            const displayed = "id" in event ? confirm(event.id) : false;
            publish(event);
            return displayed;
          } finally {
            published.resolve();
          }
        }
        const component = workspace.active.findLast((item) =>
          item.message.type === "canvas_render_component"
        )?.message;
        let delivery: Promise<boolean> | undefined;
        const tools = createTidePoolTools(
          {
            sendCanvas(event) {
              if (!current()) return;
              applyCanvasMessage(workspace, event, taint);
              delivery = deliver(event);
            },
            async manageCanvasOutput(input) {
              const { result, event } = changeCanvasOutput(
                workspace,
                input,
                taint,
              );
              if (event) await deliver(event);
              return result;
            },
            waitForCanvasDisplay: () => delivery ?? Promise.resolve(false),
          },
          component?.type === "canvas_render_component" ? component.tree : null,
          saveStl,
        );
        const result = createTidepoolToolExecutor(() => tools)(name, input)
          .then(async (message) => {
            await delivery;
            return message ?? "Error: Unknown Canvas tool.";
          });
        // Tools without an event finish under the lock. Render tools release
        // it after persistence and ordered publication, while the client ACK
        // continues to determine their eventual tool result.
        await Promise.race([published.promise, result]);
        return { result };
      });
      return result;
    },
  };
}

/** Deliver the verified GLB through the same file output as other Canvas downloads. */
export async function publishMeshToCanvas(
  data: string,
  execute: (name: string, input: Record<string, unknown>) => Promise<string>,
): Promise<void> {
  const result = await execute("tidepool_render_file", {
    label: "Generated mesh",
    filename: "mesh.glb",
    mime: "model/gltf-binary",
    data,
  });
  if (!/Output ID [0-9a-f-]{36}\.$/i.test(result)) {
    throw new Error("The generated mesh could not be saved to Canvas.");
  }
}
