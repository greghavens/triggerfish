import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import type { Page } from "puppeteer-core";
import {
  createBrowserToolExecutor,
  createBrowserTools,
} from "../../../src/tools/browser/tools/tools.ts";
import { createBrowserManager } from "../../../src/tools/browser/manager/manager.ts";
import { createDomainPolicy } from "../../../src/tools/browser/domains.ts";
import { createMemoryStorage } from "../../../src/core/storage/memory.ts";
import {
  askOwnerForAnnotation,
  createOwnerQuestionSocket,
} from "../../../src/gateway/owner_question.ts";
import { parseBrowserAnnotation } from "../../../src/core/types/browser_annotation.ts";

Deno.test("Annotation socket validates bounds, matches the originating nonce and enforces both delivery decisions", async () => {
  const image = { width: 320, height: 200, png: "test", preview: "." };
  for (
    const invalid of [
      "1,2,320,10 | over",
      "failed",
      JSON.stringify([{
        x: 1,
        y: 2,
        width: 1,
        height: 2,
        note: "x",
        other: "x",
      }]),
    ]
  ) assertEquals(parseBrowserAnnotation(invalid, image), undefined);
  for (
    const mode of ["ok", "denied-image", "denied-input", "revoke", "disconnect"]
  ) {
    const socket = createOwnerQuestionSocket(),
      peer = createOwnerQuestionSocket();
    let live = true, prompts = 0;
    const accepted = await socket.run(
      (event) => {
        if (event.type !== "owner_question") return;
        prompts++;
        assertEquals(event.annotation, image);
        peer.reply(event.nonce, "0,0,1,1 | other socket");
        socket.reply("wrong nonce", "0,0,1,1 | stale");
        socket.reply(event.nonce, "0,0,1000,1000 | exceeds image");
        if (mode === "disconnect") return socket.close();
        if (mode === "revoke") live = false;
        socket.reply(event.nonce, "2,3,10,12 | heading");
      },
      new AbortController().signal,
      () =>
        askOwnerForAnnotation(
          image,
          new AbortController().signal,
          () => live,
          (direction, content) => {
            assert(
              direction === "question"
                ? content.includes('"annotation"')
                : content.includes('"note":"heading"'),
            );
            return Promise.resolve(
              !(mode === "denied-image" && direction === "question" ||
                mode === "denied-input" && direction === "answer"),
            );
          },
        ),
    );
    assertEquals(prompts, mode === "denied-image" ? 0 : 1);
    assertEquals(
      accepted,
      mode === "ok"
        ? [{ x: 2, y: 3, width: 10, height: 12, note: "heading" }]
        : undefined,
    );
  }
});

const chromiumPath = Deno.env.get("TRIGGERFISH_TEST_CHROME");
Deno.test({
  name:
    "Owner review returns numbered PNG and immutable unmarked region pixels, fenced to the displayed document",
  ignore: !chromiumPath,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const root = await Deno.makeTempDir();
    const server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      () =>
        new Response("<body style='background:lime'>Visible page</body>", {
          headers: { "content-type": "text/html" },
        }),
    );
    const url = `http://review.fixture.invalid:${server.addr.port}/`;
    const domainPolicy = createDomainPolicy({
      allowList: ["review.fixture.invalid"],
      denyList: [],
      classifications: {},
    });
    const manager = createBrowserManager({
      chromiumPath,
      profileBaseDir: root,
      headless: true,
      launchArgs: ["--no-sandbox"],
      domainPolicy,
      storage: createMemoryStorage(),
      egressResolver: () => Promise.resolve({ ok: true, value: "127.0.0.1" }),
    });
    try {
      const launched = await manager.launch("annotation", "PUBLIC");
      assert(launched.ok, launched.ok ? "" : launched.error);
      const page = launched.value.page as Page;
      const browser = createBrowserTools({
        page,
        domainPolicy,
        dnsChecker: () => Promise.resolve({ ok: true, value: "192.0.2.20" }),
      });
      const execute = createBrowserToolExecutor(browser);
      assert((await browser.navigate(url)).ok);
      assertStringIncludes(
        (await execute("browser_show_annotate", { url }))!,
        "Error:",
      );
      const grants: (() => boolean)[] = [];
      const mark = {
        x: 30,
        y: 50,
        width: 40,
        height: 40,
        note: "Move this heading",
      };
      const result = await execute("browser_show_annotate", { url }, {
        bindResponseSource: (cb) => grants.push(cb),
        annotateBrowserPage: async (image, current) => {
          assert(current());
          assert(image.png.startsWith("iVBOR"));
          assert(image.preview.length > 0);
          await page.evaluate(() => {
            document.body.style.background = "black";
          });
          return [mark];
        },
      });
      assert(result && !result.startsWith("Error:"), result ?? "");
      const parsed = JSON.parse(result);
      assertEquals(parsed.regions[0].note, mark.note);
      assertEquals(parsed.regions[0].x, 30);
      const decoded = await page.evaluate(async ([image, region]: string[]) => {
        const results = [];
        for (const [i, data] of [image, region].entries()) {
          const bmp = await createImageBitmap(
            new Blob([Uint8Array.from(atob(data), (x) => x.charCodeAt(0))], {
              type: "image/png",
            }),
          );
          const canvas = document.createElement("canvas");
          canvas.width = bmp.width;
          canvas.height = bmp.height;
          const ctx = canvas.getContext("2d")!;
          ctx.drawImage(bmp, 0, 0);
          results.push({
            width: bmp.width,
            height: bmp.height,
            color: [...ctx.getImageData(i ? 0 : 31, i ? 0 : 51, 1, 1).data],
          });
          bmp.close();
        }
        return results;
      }, [parsed.data, parsed.regions[0].snapshot.data]);
      assert(decoded[0].color[0] > 100 && decoded[0].color[1] < 30);
      assertEquals(decoded[1], {
        width: 40,
        height: 40,
        color: [0, 255, 0, 255],
      });
      assert(grants.every((cb) => cb()));
      const stale = await execute("browser_show_annotate", { url }, {
        bindResponseSource() {},
        annotateBrowserPage: async () => {
          await page.reload({ waitUntil: "domcontentloaded" });
          return [mark];
        },
      });
      assertStringIncludes(stale!, "Error:");
      assert(grants.some((cb) => !cb()));
    } finally {
      await manager.close("annotation");
      await server.shutdown();
      await Deno.remove(root, { recursive: true });
    }
  },
});
