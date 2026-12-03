import { assertEquals, assertStringIncludes } from "@std/assert";
import type { ClassificationLevel } from "../../../src/core/types/classification.ts";
import { createDomainPolicy } from "../../../src/tools/browser/domains.ts";
import { createAutoLaunchBrowserExecutor } from "../../../src/tools/browser/executor/tools_executor.ts";
import type { BrowserManager } from "../../../src/tools/browser/manager/manager.ts";

Deno.test("a warm browser rechecks the profile watermark and binds a replacement page", async () => {
  const touched: string[] = [];
  const url = "https://93.184.216.34/";
  const frame = { url: () => url };
  const page = (id: string) => ({
    on() {},
    url: () => url,
    isClosed: () => false,
    frames: () => [frame],
    mainFrame: () => frame,
    setRequestInterception: () => Promise.resolve(),
    waitForSelector() {
      touched.push(id);
      return Promise.resolve();
    },
  });
  let currentPage = page("first");
  let taint: ClassificationLevel = "INTERNAL";
  const manager: BrowserManager = {
    domainPolicy: createDomainPolicy({
      allowList: [],
      denyList: [],
      classifications: { "93.184.216.34": "INTERNAL" },
    }),
    launch(agentId, sessionTaint) {
      return Promise.resolve(
        sessionTaint === "PUBLIC"
          ? { ok: false, error: "Profile watermark exceeds session taint" }
          : {
            ok: true,
            value: {
              agentId,
              profilePath: "fixture",
              watermark: "INTERNAL",
              page: currentPage,
            },
          },
      );
    },
    close: () => Promise.resolve(),
    isRunning: () => true,
    observeSession: () => ({ id: "mock", current: () => true }),
    getProfileWatermark: () => Promise.resolve("INTERNAL"),
  };
  const { executor } = createAutoLaunchBrowserExecutor({
    agentId: "owner",
    manager,
    getSessionTaint: () => taint,
  });
  const wait = () => executor("browser_wait", { selector: "#ready" });
  assertEquals(await wait(), "Element found: #ready");
  taint = "PUBLIC";
  assertStringIncludes((await wait()) ?? "", "watermark");
  assertEquals(touched, ["first"]);
  currentPage = page("replacement");
  taint = "INTERNAL";
  assertEquals(await wait(), "Element found: #ready");
  assertEquals(touched, ["first", "replacement"]);
});
