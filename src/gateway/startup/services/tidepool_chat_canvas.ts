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
import type { CanvasPresentation } from "../../../tools/tidepool/canvas_turn.ts";
import type { CanvasSnapshotMessage } from "../../../tools/tidepool/canvas_protocol.ts";
import {
  currentCanvasTurn,
  runInCanvasTurn,
} from "../../../core/canvas_turn.ts";
import {
  type CanvasMessage,
  createTidepoolToolExecutor,
  createTidePoolTools,
} from "../../../tools/tidepool/mod.ts";

export function namedChatCanvas(
  storage: StorageProvider,
  id: string,
  delivery: {
    readonly presentation: CanvasPresentation;
    publish(event: CanvasMessage | CanvasSnapshotMessage): void;
    confirm(renderId: string): Promise<boolean>;
    reveal(): Promise<void>;
  },
) {
  const key = "tidepool:canvas:" + id;
  const load = async () => loadCanvasWorkspace(await storage.get(key));
  return {
    read: (
      taint: ClassificationLevel,
      options?: { readonly presented?: boolean },
    ) =>
      navigator.locks.request(
        key,
        async () => {
          const { active } = await load();
          return (options?.presented
            ? delivery.presentation.visible(active)
            : active).filter((item) => canFlowTo(item.taint ?? "PUBLIC", taint))
            .map((item) => item.message);
        },
      ),
    publishSnapshot(
      taint: ClassificationLevel,
      canPublish: () => Promise<boolean>,
    ) {
      return navigator.locks.request(key, async () => {
        const { active } = await load();
        if (!await canPublish() || delivery.presentation.pending) return;
        const outputs = active.filter((item) =>
          canFlowTo(item.taint ?? "PUBLIC", taint)
        )
          .map((item) => item.message);
        delivery.publish({ type: "canvas_snapshot", outputs });
      });
    },
    execute(
      name: string,
      input: Record<string, unknown>,
      current: () => boolean,
      taint: ClassificationLevel = "PUBLIC",
    ) {
      const turn = currentCanvasTurn();
      return navigator.locks.request(
        key,
        () =>
          runInCanvasTurn(turn, async () => {
            const workspace = await load();
            if (!current()) return "Error: Chat closed.";
            const before = workspace.active.slice();
            async function deliver(event: CanvasMessage) {
              await storage.set(key, JSON.stringify(workspace));
              if (
                delivery.presentation.defer(before, delivery.reveal)
              ) return false;
              if (event.type === "canvas_remove") {
                delivery.presentation.remove(event.outputId);
              } else if (delivery.presentation.pending) return false;
              if (!current()) return false;
              const displayed = "id" in event
                ? delivery.confirm(event.id)
                : false;
              delivery.publish(event);
              return displayed;
            }
            const component = workspace.active.findLast((item) =>
              item.message.type === "canvas_render_component"
            )?.message;
            let presented: Promise<boolean> | undefined;
            const tools = createTidePoolTools(
              {
                sendCanvas(event) {
                  applyCanvasMessage(workspace, event, taint);
                  presented = deliver(event);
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
                waitForCanvasDisplay: () => presented ?? Promise.resolve(false),
              },
              component?.type === "canvas_render_component"
                ? component.tree
                : null,
            );
            const result = await createTidepoolToolExecutor(() => tools)(
              name,
              input,
            );
            await presented;
            return result ?? "Error: Unknown Canvas tool.";
          }),
      );
    },
  };
}
