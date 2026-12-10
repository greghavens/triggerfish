/** @module tools/browser/tools/preference_document */

import type { Page } from "puppeteer-core";
import type { ToolExecutionContext } from "../../../core/types/tool.ts";
import { BrowserCommandRefused, frameClient } from "./page_interactions.ts";

/** Pin the actual top-level document, loader and unpartitioned storage key for preference access. */
export async function bindPreferenceDocument(
  page: Page,
  url: string,
  context: ToolExecutionContext | undefined,
  check: () => void,
) {
  const refuse = () =>
    new BrowserCommandRefused(
      "The managed preference document is unavailable.",
    );
  const authority = context?.reauthorizeBrowserProfile;
  const origin = new URL(url).origin;
  if (!authority || new URL(url).protocol !== "https:") throw refuse();
  const client = frameClient(page.mainFrame());
  async function currentFrame() {
    check();
    const { frameTree: { frame } } = await client.send("Page.getFrameTree");
    if (
      frame.parentId || !frame.loaderId || frame.securityOrigin !== origin ||
      frame.url + (frame.urlFragment ?? "") !== url ||
      frameClient(page.mainFrame()) !== client
    ) throw refuse();
    const { storageKey } = await client.send("Storage.getStorageKeyForFrame", {
      frameId: frame.id,
    });
    if (storageKey !== origin && storageKey !== origin + "/") throw refuse();
    check();
    return frame;
  }
  const frame = await currentFrame();
  const { root } = await client.send("DOM.getDocument", { depth: 0 });
  return {
    identity: frame.id + "/" + frame.loaderId + "/" + root.backendNodeId,
    async call(fn: string, args: readonly unknown[]) {
      const now = await currentFrame();
      if (now.id !== frame.id || now.loaderId !== frame.loaderId) {
        throw refuse();
      }
      const { executionContextId } = await client.send(
        "Page.createIsolatedWorld",
        { frameId: frame.id, worldName: "triggerfish-managed-preferences" },
      );
      const objectGroup = crypto.randomUUID();
      try {
        const { object } = await client.send("DOM.resolveNode", {
          backendNodeId: root.backendNodeId,
          executionContextId,
          objectGroup,
        });
        if (!object.objectId || !await authority()) throw refuse();
        check();
        const { result, exceptionDetails } = await client.send(
          "Runtime.callFunctionOn",
          {
            objectId: object.objectId,
            functionDeclaration: fn,
            arguments: args.map((value) => ({ value })),
            returnByValue: true,
            awaitPromise: true,
          },
        );
        check();
        if (exceptionDetails || !result.value) throw refuse();
        return result.value;
      } finally {
        await client.send("Runtime.releaseObjectGroup", { objectGroup }).catch(
          () => {},
        );
      }
    },
  };
}
