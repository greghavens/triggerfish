import { assert, assertEquals, assertThrows } from "@std/assert";
import type { Page } from "puppeteer-core";
import { createOrchestrator } from "../../../src/agent/orchestrator/orchestrator.ts";
import { createProviderRegistry } from "../../../src/agent/llm.ts";
import { createHookRunner } from "../../../src/core/policy/hooks/hooks.ts";
import { createPolicyEngine } from "../../../src/core/policy/engine.ts";
import { createMemoryStorage } from "../../../src/core/storage/memory.ts";
import {
  type ChannelId,
  createSession,
  type UserId,
} from "../../../src/core/types/session.ts";
import { watermarkKey } from "../../../src/tools/browser/executor/watermark.ts";
import { createPathClassifier } from "../../../src/core/security/path_classification.ts";
import { createBrowserManager } from "../../../src/tools/browser/manager/manager.ts";
import { createDomainPolicy } from "../../../src/tools/browser/domains.ts";
import {
  buildBrowserToolDefinitions,
  createAutoLaunchBrowserExecutor,
} from "../../../src/tools/browser/tools/tools.ts";
import {
  attachmentPath,
  pinAttachment,
} from "../../../src/exec/attachment_identity.ts";
import { attachmentLimit } from "../../../src/exec/sandbox/attachment_file.ts";

Deno.test({
  name:
    "attachment identity refuses protected files, symlink ancestors and hardlinks",
  ignore: Deno.build.os !== "linux",
  async fn() {
    const tmp = await Deno.makeTempDir(), root = tmp + "/workspace";
    try {
      await Deno.mkdir(root);
      for (
        const path of [
          "../outside",
          "/tmp/a",
          ".env",
          "x/.ssh/id_rsa",
          "User Data/Default/Cookies",
          "account.pem",
          "triggerfish.yaml",
          "SPINE.md",
        ]
      ) assert(!attachmentPath(path), path);
      await Deno.writeTextFile(tmp + "/outside", "secret");
      await Deno.link(tmp + "/outside", root + "/hard.txt");
      await Deno.symlink(tmp + "/outside", root + "/soft.txt");
      await Deno.symlink(tmp, root + "/sub");
      for (const path of ["hard.txt", "soft.txt", "sub/outside"]) {
        assertThrows(() => pinAttachment(root, path));
      }
      await Deno.writeTextFile(root + "/ok.txt", "public");
      assert(pinAttachment(root, "ok.txt").stamp);
      await Deno.writeFile(
        root + "/large.bin",
        new Uint8Array(attachmentLimit + 1),
      );
      assertThrows(() => pinAttachment(root, "large.bin"));
    } finally {
      await Deno.remove(tmp, { recursive: true });
    }
  },
});

const chromiumPath = Deno.env.get("TRIGGERFISH_TEST_CHROME");
Deno.test({
  name:
    "registered browser upload/drop release exact authorized workspace bytes only after hooks",
  ignore: !chromiumPath || Deno.build.os !== "linux",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const tmp = await Deno.makeTempDir(), work = tmp + "/workspace";
    await Deno.mkdir(work);
    const file = work + "/note.bin";
    const encoded = [0, 255, 3, 7];
    await Deno.writeFile(file, Uint8Array.from(encoded));
    await Deno.writeTextFile(work + "/other.txt", "report");
    await Deno.writeTextFile(work + "/restricted.txt", "classified");
    await Deno.writeTextFile(
      work + "/private.txt",
      "-----BEGIN PRIVATE KEY-----",
    );
    const fixture =
      '<input type="file" multiple id="pick"><div id="drop">drop</div>';
    const server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      () => new Response(fixture, { headers: { "content-type": "text/html" } }),
    );
    const origin = "http://93.184.216.35:" + server.addr.port,
      url = origin + "/form";
    let allowed = true;
    const basePolicy = createDomainPolicy({
      allowList: ["93.184.216.35"],
      denyList: [],
      classifications: {},
    });
    const policy = {
      ...basePolicy,
      isAllowed: (u: string) => allowed && basePolicy.isAllowed(u),
    };
    const storage = createMemoryStorage();
    const manager = createBrowserManager({
      chromiumPath,
      profileBaseDir: tmp + "/profiles",
      headless: true,
      launchArgs: ["--no-sandbox"],
      storage,
      domainPolicy: policy,
      egressResolver: (host) =>
        Promise.resolve(
          host === "93.184.216.35"
            ? { ok: true, value: "127.0.0.1" }
            : { ok: false, error: "blocked" },
        ),
    });
    const auto = createAutoLaunchBrowserExecutor({
      manager,
      agentId: "owner",
      getSessionTaint: () => "PUBLIC",
    });
    try {
      const launched = await manager.launch("owner", "PUBLIC");
      assert(launched.ok);
      const page = launched.value.page as Page;
      await page.goto(url);
      const base = createHookRunner(createPolicyEngine());
      const scope = {};
      const session = createSession({
        userId: "owner" as UserId,
        channelId: "cli" as ChannelId,
      });
      const classifier = createPathClassifier({
        paths: new Map([[work + "/restricted.txt", "RESTRICTED"]]),
        defaultClassification: "PUBLIC",
      });
      const read = { name: "read_file", description: "read", parameters: {} };
      let revokeOnOutput = false;
      let mode = "", postAction: (() => Promise<void>) | undefined;
      const gate: string[] = [];
      const agent = createOrchestrator({
        tools: [read, ...buildBrowserToolDefinitions()],
        getWorkspacePath: () => work,
        getSessionTaint: () => "PUBLIC",
        isOwnerSession: () => true,
        captureBrowserSession: () => ({ scope, current: () => true }),
        providerRegistry: createProviderRegistry(),
        pathClassifier: classifier,
        domainClassifier: {
          classify: () => ({ classification: "PUBLIC", source: "default" }),
        },
        hookRunner: {
          async evaluateHook(hook, ctx) {
            const tool = ctx.input.tool_name;
            const mark = hook + ":" +
              String(hook === "PRE_OUTPUT" ? ctx.input.operation : tool);
            gate.push(mark);
            const verdict = await base.evaluateHook(hook, ctx);
            if (
              hook === "POST_TOOL_RESPONSE" && tool === "browser_upload" &&
              postAction
            ) await postAction();
            if (
              hook === "PRE_OUTPUT" &&
              ctx.input.operation === "browser_file_transfer"
            ) {
              if (revokeOnOutput) {
                await storage.set(watermarkKey("owner"), "RESTRICTED");
              }
              assert(typeof ctx.input.content === "string");
              assert(!JSON.stringify(ctx.auditInput).includes('"base64"'));
            }
            return mark === mode
              ? { ...verdict, action: "BLOCK", allowed: false }
              : verdict;
          },
        },
        async toolExecutor(name, args, context) {
          return (await auto.executor(name, args, context)) ??
            "Error: unexpected tool";
        },
      });
      const call = (name: string, args: Record<string, unknown>) =>
        agent.executeOperatorTool({ name, args: { url, ...args } }, {
          session,
          targetClassification: "PUBLIC",
          requireActiveTool: true,
        });
      const upload = () =>
        call("browser_upload", { selector: "#pick", path: "note.bin" });
      const fileCount = () =>
        page.$eval("#pick", (el) => (el as HTMLInputElement).files!.length);
      const clear = () =>
        page.$eval("#pick", (el) => {
          (el as HTMLInputElement).value = "";
        });
      for (
        const gateName of [
          "PRE_TOOL_CALL:read_file",
          "POST_TOOL_RESPONSE:browser_upload",
          "POST_TOOL_RESPONSE:read_file",
          "PRE_OUTPUT:browser_file_transfer",
        ]
      ) {
        mode = gateName;
        const result = await upload();
        assert(
          !result.ok || result.value.startsWith("Error:"),
          gateName + " " + JSON.stringify(result),
        );
        assertEquals(await fileCount(), 0);
      }
      mode = "";
      const unsafeTarget = await call("browser_upload", {
        selector: "#pick:has(~input[value])",
        path: "note.bin",
      });
      assert(!unsafeTarget.ok || unsafeTarget.value.startsWith("Error:"));
      assertEquals(await fileCount(), 0);
      const secret = await call("browser_upload", {
        selector: "#pick",
        path: "restricted.txt",
      });
      assert(!secret.ok || secret.value.startsWith("Error:"));
      assertEquals(await fileCount(), 0);
      await page.evaluate(() =>
        document.querySelector("#pick")!.addEventListener(
          "input",
          () => alert("fixture"),
          { once: true },
        )
      );
      const success = await upload();
      assert(success.ok, JSON.stringify(success));
      assertEquals(success.value, "Done.");
      assertEquals(
        await page.$eval("#pick", async (el) =>
          Array.from(
            new Uint8Array(
              await (el as HTMLInputElement).files![0].arrayBuffer(),
            ),
          )),
        encoded,
      );
      await clear();
      const invalid = await call("browser_upload", {
        selector: "#pick",
        path: "private.txt",
      });
      assert(!invalid.ok || invalid.value.startsWith("Error:"));
      assertEquals(await fileCount(), 0);
      await page.evaluate(() =>
        document.querySelector("#drop")!.addEventListener("drop", (event) => {
          const names = Array.from(
            (event as DragEvent).dataTransfer!.files,
            (f) => f.name,
          );
          document.querySelector("#drop")!.textContent = names.join(",");
        })
      );
      const drop = await call("browser_drop", {
        selector: "#drop",
        paths: ["note.bin", "other.txt"],
      });
      assert(drop.ok, JSON.stringify(drop));
      assertEquals(
        await page.$eval("#drop", (el) => el.textContent),
        "note.bin,other.txt",
      );
      await page.$eval("#drop", (el) => {
        el.addEventListener("dragenter", (event) => {
          const count = (event as DragEvent).dataTransfer!.files.length;
          const replacement = document.createElement("div");
          replacement.id = "drop";
          replacement.textContent = String(count);
          el.replaceWith(replacement);
        }, { once: true });
      });
      const changedDrop = await call("browser_drop", {
        selector: "#drop",
        path: "note.bin",
      });
      assert(!changedDrop.ok || changedDrop.value.startsWith("Error:"));
      assertEquals(await page.$eval("#drop", (el) => el.textContent), "0");
      for (
        const change of [async () => {
          await Deno.writeTextFile(file, "replacement");
        }, () =>
          page.$eval("#pick", (el) => {
            el.replaceWith(el.cloneNode());
          }), () => {
          allowed = false;
          return Promise.resolve();
        }]
      ) {
        postAction = change;
        const rejected = await upload();
        assert(
          !rejected.ok || rejected.value.startsWith("Error:"),
          JSON.stringify(rejected),
        );
        assertEquals(await fileCount(), 0);
        postAction = undefined;
        allowed = true;
      }
      postAction = () => storage.set(watermarkKey("owner"), "RESTRICTED");
      const deniedByWatermark = await upload();
      assert(
        !deniedByWatermark.ok || deniedByWatermark.value.startsWith("Error:"),
      );
      assertEquals(await fileCount(), 0);
      postAction = undefined;
      await storage.set(watermarkKey("owner"), "PUBLIC");
      const positive = await upload();
      assert(positive.ok && positive.value === "Done.");
      assertEquals(await fileCount(), 1);
      await clear();
      revokeOnOutput = true;
      const late = await upload();
      assert(!late.ok || late.value.startsWith("Error:"));
      assertEquals(await fileCount(), 0);
      assert(gate.includes("POST_TOOL_RESPONSE:read_file"));
    } finally {
      await auto.close();
      await server.shutdown();
      await Deno.remove(tmp, { recursive: true });
    }
  },
});
