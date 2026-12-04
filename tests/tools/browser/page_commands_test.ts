import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import type { Page } from "puppeteer-core";
import { createBrowserManager } from "../../../src/tools/browser/manager/manager.ts";
import { createDomainPolicy } from "../../../src/tools/browser/domains.ts";
import { createMemoryStorage } from "../../../src/core/storage/memory.ts";
import {
  createBrowserToolExecutor,
  createBrowserTools,
} from "../../../src/tools/browser/tools/tools.ts";
import { BROWSER_PAGE_COMMANDS } from "../../../src/core/security/browser_page_commands.ts";
import type { ClassificationLevel } from "../../../src/core/types/classification.ts";
import { filterToolsForRole } from "../../../src/gateway/tools/defs/role_filter.ts";
import { buildBrowserToolDefinitions } from "../../../src/tools/browser/executor/tools_defs.ts";

Deno.test("every managed page command is restricted to the owner and has its own definition", () => {
  const tools = buildBrowserToolDefinitions();
  const names = new Set(tools.map((tool) => tool.name));
  assertEquals(names.size, tools.length);
  assert(Object.keys(BROWSER_PAGE_COMMANDS).every((name) => names.has(name)));
  assertEquals(filterToolsForRole(tools, false), []);
});

const chromiumPath = Deno.env.get("TRIGGERFISH_TEST_CHROME");
Deno.test({
  name:
    "Chromium performs policy-bound page commands, captures, dialogs, history and tab operations",
  ignore: !chromiumPath,
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const dir = await Deno.makeTempDir();
    const html =
      `<!doctype html><meta charset=utf-8><p id="title">Visible sample</p>
      <input type="checkbox" id="check"><input id="field" placeholder="Search"><select aria-label="Region" id="region"><option>East</option><option>West</option></select><button id="button">click</button>
      <button id="confirm" onclick="document.querySelector('#answer').textContent=String(confirm('OK?'))">confirm</button><span id="answer"></span>
      <div draggable="true" id="source">from</div><div id="drop">to</div>
      <script>
        const log=[]; window.seen=log;
        for (const type of ['dblclick','mouseenter','mousedown','mouseup','mousemove','wheel','keydown','keyup','drop']) {
          document.addEventListener(type,e=>log.push(type + ':' + (e.dataTransfer?.getData('text/plain') || e.key || e.target.id)),true);
        }
        document.addEventListener('dragover',e=>e.preventDefault());
      </script>`;
    const server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      (request) =>
        new Response(
          new URL(request.url).pathname === "/child"
            ? "<p>child content</p>"
            : html,
          { headers: { "content-type": "text/html" } },
        ),
    );
    const origin = `http://browser.fixture.invalid:${server.addr.port}`;
    const first = origin + "/first", second = origin + "/second";
    let taint: ClassificationLevel = "PUBLIC";
    let domainAllowed = true;
    let allowChild = true;
    const basePolicy = createDomainPolicy({
      allowList: ["browser.fixture.invalid", "frame.fixture.invalid"],
      denyList: [],
      classifications: {},
    });
    const domainPolicy = {
      ...basePolicy,
      isAllowed: (url: string) =>
        domainAllowed && basePolicy.isAllowed(url) &&
        (allowChild || new URL(url).hostname !== "frame.fixture.invalid"),
    };
    const manager = createBrowserManager({
      chromiumPath,
      profileBaseDir: dir,
      headless: true,
      launchArgs: ["--no-sandbox"],
      storage: createMemoryStorage(),
      domainPolicy,
      getSessionTaint: () => taint,
      egressResolver: (hostname) =>
        Promise.resolve(
          ["browser.fixture.invalid", "frame.fixture.invalid"].includes(
              hostname,
            )
            ? { ok: true, value: "127.0.0.1" }
            : { ok: false, error: "blocked" },
        ),
    });
    try {
      const browser = await manager.launch("page-tests", "PUBLIC");
      assert(browser.ok, browser.ok ? "" : browser.error);
      const page = browser.value.page as Page;
      const tools = createBrowserTools({
        page,
        domainPolicy,
        getSessionTaint: () => taint,
        dnsChecker: () => Promise.resolve({ ok: true, value: "192.0.2.10" }),
      });
      const run = createBrowserToolExecutor(tools);
      const call = async (name: string, args: Record<string, unknown> = {}) => {
        const result = await run(name, { url: first, ...args });
        assert(result && !result.startsWith("Error:"), name + " = " + result);
        return result;
      };
      const tabs = JSON.parse((await run("browser_tab_list", {}))!);
      assertEquals(tabs.tabs.length, 1);
      assertStringIncludes(
        (await run("browser_hover", { url: first, selector: "#button" }))!,
        "Error:",
      );
      assert((await tools.navigate(first)).ok);
      const projection = JSON.parse((await run("browser_snapshot",{url:first,controls:true}))!);
      const regionControl = projection.controls.find((c: {label:string})=>c.label==="Region");
      assert(regionControl && regionControl.options.includes("West"));
      assertStringIncludes((await run("browser_select",{url:first,control:regionControl.id,value:"West"}))!, "Selected");
      assertEquals(await page.$eval("#region", el => (el as HTMLSelectElement).value),"West");
      assertStringIncludes((await run("browser_select",{url:first,control:regionControl.id,value:"East"}))!, "Error:");
      const choose = (label: string): NonNullable<import("../../../src/core/types/system_one.ts").AskSystemOne> =>
        async (state, questions) => {
          const target = questions.target;
          assert(target.type === "choice");
          assert(!JSON.stringify({state, questions}).includes("private field value"));
          const id = Object.keys(target.criteria).find(id => target.criteria[id] === label);
          assert(id);
          return {answers:{target:{type:"choice", choice:id, confidence:1, probabilities:{[id]:1}}}};
        };
      assertStringIncludes(await run("browser_click", {url:first, target:"the plain click button"}, {askSystemOne:choose("click")}) ?? "", "Clicked:");
      assertStringIncludes(await run("browser_type", {url:first, target:"search box",text:"private field value"}, {askSystemOne:choose("Search")}) ?? "", "Typed into");
      assertStringIncludes(await run("browser_select", {url:first, target:"region", value:"West"}, {askSystemOne:choose("Region")}) ?? "", "Selected");
      assertEquals(await page.$eval("#region", el => (el as HTMLSelectElement).value),"West");
      assertEquals(await page.$eval("#field", el => (el as HTMLInputElement).value),"private field value");
      await page.$eval("#field", el => { (el as HTMLInputElement).value = ""; });
      await page.evaluate(() => {
        console.log("console fixture");
        console.warn("warning fixture", 17);
        console.error({ objectValue: "skip preview" });
        console.debug("debug fixture");
      });
      const grants: (() => boolean)[] = [];
      const diagnostic = await run("browser_console", {
        url: first,
        level: "warning",
      }, {
        bindResponseSource: (verify) => grants.push(verify),
      });
      assert(diagnostic && !diagnostic.startsWith("Error:"), diagnostic ?? "");
      assertStringIncludes(diagnostic, "warning fixture 17");
      assert(
        !diagnostic.includes("console fixture") &&
          !diagnostic.includes("skip preview"),
      );
      assert(grants.every((check) => check()));
      domainAllowed = false;
      assert(grants.some((check) => !check()));
      domainAllowed = true;
      assertStringIncludes(
        await call("browser_console", { level: "debug" }),
        "debug fixture",
      );
      await page.evaluate(() => {
        console.clear();
        for (let i = 0; i < 40; i++) console.log(i, "x".repeat(700));
      });
      const lines = JSON.parse(await call("browser_console")).messages as {
        text: string;
      }[];
      assertEquals(lines.length, 32);
      assert(lines.every((entry) => entry.text.length <= 512));
      assert(lines[0].text.startsWith("8 "));
      assert(grants.some((check) => !check()));
      const documentGrants: (() => boolean)[] = [];
      await run("browser_console", { url: first }, {
        bindResponseSource: (verify) => documentGrants.push(verify),
      });
      await call("browser_reload");
      assert(documentGrants.some((check) => !check()));
      assert(!(await call("browser_console")).includes("xxxxx"));
      await call("browser_check", { selector: "#check" });
      await call("browser_check", { selector: "#check" });
      assertEquals(
        await page.$eval("#check", (el) => (el as HTMLInputElement).checked),
        true,
      );
      await call("browser_uncheck", { selector: "#check" });
      assertEquals(
        await page.$eval("#check", (el) => (el as HTMLInputElement).checked),
        false,
      );
      await call("browser_fill", {
        selector: "#field",
        text: "sample",
        submit: true,
      });
      assert(
        await page.evaluate(() =>
          (window as unknown as { seen: string[] }).seen.includes(
            "keydown:Enter",
          )
        ),
      );
      await call("browser_keydown", { key: "Shift" });
      await call("browser_press", { key: "A" });
      await call("browser_keyup", { key: "Shift" });
      assertStringIncludes(
        (await run("browser_press", { url: first, key: "Control" }))!,
        "Error:",
      );
      await call("browser_hover", { selector: "#button" });
      await page.evaluate(() => {
        const rect = document.querySelector("#button")!.getBoundingClientRect();
        const overlay = document.createElement("button");
        overlay.id = "overlay";
        Object.assign(overlay.style, {
          position: "fixed",
          left: rect.x + "px",
          top: rect.y + "px",
          width: rect.width + "px",
          height: rect.height + "px",
          zIndex: "1000",
        });
        document.body.append(overlay);
      });
      assertStringIncludes(
        (await run("browser_dblclick", { url: first, selector: "#button" }))!,
        "Error:",
      );
      await page.evaluate(() => document.querySelector("#overlay")!.remove());
      await call("browser_dblclick", { selector: "#button" });
      await call("browser_mousemove", { x: 30, y: 30 });
      await call("browser_mousedown");
      await call("browser_mouseup");
      await call("browser_mousewheel", { deltaX: 0, deltaY: 30 });
      await call("browser_drag", { source: "#source", target: "#drop" });
      await call("browser_drop", { selector: "#drop", text: "payload" });
      assertStringIncludes(
        (await run("browser_drop", {
          url: first,
          selector: "#drop",
          text: "payload",
          path: "unmanaged",
        }))!,
        "Error:",
      );
      const events = await page.evaluate(() =>
        Reflect.get(window, "seen") as string[]
      );
      assert(events.includes("drop:payload"));
      assert(events.includes("dblclick:button"));
      assert(events.includes("keyup:Shift"));
      await call("browser_highlight", { selector: "#title" });
      await call("browser_highlight", { selector: "#title", hide: true });
      assertEquals(
        JSON.parse(await call("browser_generate_locator", { selector: "p" }))
          .selector,
        "#title",
      );
      assert(
        JSON.parse(await call("browser_find", { text: "visible SAMPLE" })).lines
          .includes("Visible sample"),
      );
      assertEquals(
        JSON.parse(
          await call("browser_find", {
            text: "/VISIBLE s[a-z]+/i",
            regex: true,
          }),
        ).lines,
        ["Visible sample"],
      );
      assertStringIncludes(
        (await run("browser_find", { url: first, text: "(", regex: true }))!,
        "Error:",
      );
      assertStringIncludes(
        (await run("browser_find", {
          url: first,
          text: ".{0,1000}z",
          regex: true,
        }))!,
        "Error:",
      );
      await page.evaluate(() => {
        const block = document.createElement("p");
        block.id = "search-budget-fixture";
        block.textContent = "a".repeat(90000);
        document.body.append(block);
      });
      assertEquals(
        JSON.parse(await call("browser_find", { text: "a{80}z", regex: true }))
          .truncated,
        true,
      );
      await page.evaluate(() =>
        document.querySelector("#search-budget-fixture")!.remove()
      );
      await call("browser_resize", { width: 720, height: 480 });
      assertStringIncludes(
        (await run("browser_resize", {
          url: first,
          width: 100000,
          height: 480,
        }))!,
        "Error:",
      );
      await call("browser_dialog_accept", { selector: "#confirm" });
      assertEquals(await page.$eval("#answer", (el) => el.textContent), "true");
      await call("browser_dialog_dismiss", { selector: "#confirm" });
      assertEquals(
        await page.$eval("#answer", (el) => el.textContent),
        "false",
      );
      const dialogSnapshot = Promise.withResolvers<string | null>();
      page.once("dialog", () => {
        dialogSnapshot.resolve(run("browser_snapshot", {}));
      });
      await page.evaluate(() => {
        setTimeout(() => alert("fixture"), 20);
      });
      const pending = "Error: Respond to the pending page dialog first.";
      assertEquals(await dialogSnapshot.promise, pending);
      assertEquals(await run("browser_snapshot", {}), pending);
      assertEquals(
        await run("browser_click", { url: first, selector: "#button" }),
        pending,
      );
      await call("browser_dialog_dismiss");
      // Model a primary-target swap on the same URL without allowing Chromium
      // to write any network data under an unobserved session.
      const frame = page.mainFrame();
      const replacement = await page.createCDPSession();
      Object.defineProperty(frame, "client", {
        configurable: true,
        value: replacement,
      });
      try {
        assertStringIncludes(
          (await run("browser_snapshot", {}))!,
          "target changed",
        );
        assert(!(await tools.navigate(first)).ok);
      } finally {
        Reflect.deleteProperty(frame, "client");
        await replacement.detach();
      }
      const png = JSON.parse(await call("browser_screenshot"));
      assert(atob(png.data).startsWith("\x89PNG"));
      assertEquals(atob(png.data).length, png.byteLength);
      const region = async (hires: boolean) => {
        const result = JSON.parse(
          await call("browser_screenshot", {
            selector: "#button",
            hires,
            filename: "button.png",
          }),
        );
        assertEquals(result.filename, "button.png");
        const view = new DataView(Uint8Array.fromBase64(result.data).buffer);
        return [view.getUint32(16), view.getUint32(20)];
      };
      assertStringIncludes(
        (await run("browser_screenshot", {
          url: first,
          selector: "body:has(input[value])",
        }))!,
        "Error:",
      );
      const [w, h] = await region(false);
      assert(w > 0 && w < 720 && h > 0 && h < 480);
      assertEquals(await region(true), [w * 2, h * 2]);
      assertStringIncludes(
        (await run("browser_screenshot", {
          url: first,
          filename: "../outside.png",
        }))!,
        "Error:",
      );
      const pdf = JSON.parse(
        await call("browser_pdf", { filename: "document.pdf" }),
      );
      assertEquals(pdf.filename, "document.pdf");
      assert(atob(pdf.data).startsWith("%PDF-"));
      assertEquals(atob(pdf.data).length, pdf.byteLength);
      // Successful input may rebuild a child frame without changing the parent URL.
      for (
        const [name, selector] of [["browser_click", "#button"], [
          "browser_check",
          "#check",
        ]] as const
      ) {
        await page.evaluate((selector) => {
          const control = document.querySelector(selector) as HTMLInputElement;
          control.checked = false;
          control.onclick = () => {
            const child = document.createElement("iframe");
            child.className = "receipt";
            document.body.append(child);
          };
        }, selector);
        assertEquals(await call(name, { selector }), "Done.");
        assertEquals(await page.$$eval(".receipt", (els) => els.length), 1);
        assertEquals(page.url(), first);
        await page.evaluate((selector) => {
          (document.querySelector(selector) as HTMLInputElement).onclick = null;
          document.querySelector(".receipt")!.remove();
        }, selector);
      }
      for (
        const args of [{ timeout: 60001 }, { selector: "#never", timeout: 0 }]
      ) {
        assertStringIncludes((await run("browser_wait", args))!, "Wait error:");
      }
      for (
        const args of [{ timeout: 60000 }, {
          selector: "#never",
          timeout: 60000,
        }]
      ) {
        const controller = new AbortController();
        const waiting = run("browser_wait", args, {
          signal: controller.signal,
        });
        const timer = setTimeout(() => controller.abort(), 40);
        const started = performance.now();
        try {
          assertStringIncludes((await waiting)!, "Error:");
          assert(performance.now() - started < 2000);
        } finally {
          clearTimeout(timer);
        }
      }
      // Verify inherited origins and independent permissions for foreign frames.
      await page.evaluate(async () => {
        for (const mode of ["blank", "inline"]) {
          const frame = document.createElement("iframe");
          if (mode === "inline") frame.srcdoc = "<p>same origin</p>";
          const ready = new Promise<void>((r) => {
            frame.onload = () => r();
          });
          document.body.append(frame);
          await ready;
        }
      });
      assertStringIncludes(await call("browser_snapshot"), "Visible sample");
      await call("browser_screenshot");
      await call("browser_press", { key: "a" });
      await page.evaluate(async () => {
        const opaque = document.createElement("iframe");
        opaque.id = "opaque";
        opaque.sandbox.add("allow-scripts");
        opaque.srcdoc = "<p>opaque</p>";
        const loaded = new Promise<void>((r) => {
          opaque.onload = () => r();
        });
        document.body.append(opaque);
        await loaded;
      });
      assertStringIncludes(
        (await run("browser_screenshot", { url: first }))!,
        "Error:",
      );
      await page.evaluate(() => document.querySelector("#opaque")!.remove());
      const foreign = "http://frame.fixture.invalid:" + server.addr.port +
        "/child";
      await page.evaluate(async (url) => {
        const frame = document.createElement("iframe");
        frame.id = "foreign";
        const ready = new Promise<void>((r) => {
          frame.onload = () => r();
        });
        frame.src = url;
        document.body.append(frame);
        await ready;
      }, foreign);
      await page.frames().find((f) => f.url() === foreign)!.evaluate(() =>
        console.warn("embedded only")
      );
      await page.evaluate(() => console.warn("foreign frame active"));
      const deniedConsole = await run("browser_console", { url: first });
      assertStringIncludes(deniedConsole!, "Error:");
      const sources: (() => boolean)[] = [];
      assert(
        !(await run("browser_screenshot", { url: first }, {
          bindResponseSource: (verify) => sources.push(verify),
        }))?.startsWith("Error:"),
      );
      assert(sources.length && sources.every((verify) => verify()));
      await call("browser_dblclick", { selector: "#button" });
      assertStringIncludes(
        (await run("browser_press", { url: first, key: "a" }))!,
        "Error:",
      );
      const changedFrame = await run("browser_describe", {}, {
        async describeBrowserPage(_prompt, _image, current) {
          assert(current());
          await page.evaluate(async () => {
            const frame = document.querySelector(
              "#foreign",
            ) as HTMLIFrameElement;
            const loaded = new Promise<void>((r) => {
              frame.onload = () => r();
            });
            frame.src += "?changed";
            await loaded;
          });
          assert(!current());
          return "outdated description";
        },
      });
      assertStringIncludes(changedFrame!, "Error:");
      // Even a no-content success must not cross source revocation during dispatch.
      await page.evaluate(() => {
        const button = document.querySelector("#button") as HTMLButtonElement;
        button.onclick = () => {
          const frame = document.createElement("iframe");
          frame.className = "revoke-on-attach";
          document.body.append(frame);
        };
      });
      page.once("frameattached", () => {
        allowChild = false;
      });
      assertStringIncludes(
        (await run("browser_click", { url: first, selector: "#button" }))!,
        "Error:",
      );
      assertEquals(
        await page.$$eval(".revoke-on-attach", (els) => els.length),
        1,
      );
      await page.evaluate(() => {
        (document.querySelector("#button") as HTMLButtonElement).onclick = null;
        document.querySelector(".revoke-on-attach")!.remove();
      });
      allowChild = false;
      assert(!sources.every((verify) => verify()));
      assertStringIncludes(
        (await run("browser_pdf", { url: first }))!,
        "Error:",
      );
      assertStringIncludes(
        await call("browser_find", { text: "visible sample" }),
        "Visible sample",
      );
      assertStringIncludes(await call("browser_snapshot"), "Visible sample");
      await page.evaluate(() => document.querySelector("#foreign")?.remove());
      allowChild = true;
      await page.evaluate(() => console.warn("main realm after detach"));
      allowChild = false;
      assertStringIncludes(
        (await run("browser_console", { url: first }))!,
        "Error:",
      );
      allowChild = true;
      const afterDetach = await call("browser_console");
      assert(
        !afterDetach.includes("embedded only") &&
          !afterDetach.includes("foreign frame active"),
      );
      const childFrame = page.frames().find((frame) =>
        frame !== page.mainFrame()
      )!;
      await childFrame.evaluate(() => console.warn("same origin child only"));
      assert(
        !(await call("browser_console")).includes("same origin child only"),
      );
      // A selector triggers a same-origin child dialog with a distinct frameId.
      await page.evaluate(() => {
        const button = document.createElement("button");
        button.id = "childDialog";
        button.onclick = () => {
          const child = document.querySelector("iframe")!;
          (child.contentWindow as Window & typeof globalThis).confirm(
            "foreign frame",
          );
        };
        document.body.prepend(button);
        button.textContent = "child dialog";
      });
      assertStringIncludes(
        (await run("browser_dialog_accept", {
          url: first,
          selector: "#childDialog",
        }))!,
        "Error:",
      );
      await call("browser_dialog_dismiss", { selector: "#confirm" });
      assertEquals(
        await page.$eval("#answer", (el) => el.textContent),
        "false",
      );
      // A delayed dialog after a failed selector operation cannot wedge the page.
      await page.evaluate(() => {
        const button = document.querySelector(
          "#childDialog",
        ) as HTMLButtonElement;
        button.onclick = () =>
          setTimeout(() => {
            document.querySelector("#answer")!.textContent = String(
              confirm("late"),
            );
          }, 3200);
      });
      assertStringIncludes(
        (await run("browser_dialog_accept", {
          url: first,
          selector: "#childDialog",
        }))!,
        "Error:",
      );
      await page.waitForFunction(() =>
        document.querySelector("#answer")?.textContent === "false"
      );
      await new Promise((resolve) => setTimeout(resolve, 400));
      assertStringIncludes(
        (await run("browser_dialog_accept", {
          url: first,
          selector: "#confirm",
        }))!,
        "Error:",
      );
      await call("browser_reload");
      // An unsolicited dialog during an ordinary click is dismissed before the queue is released.
      await call("browser_click", { selector: "#confirm" });
      assertEquals(
        await page.$eval("#answer", (el) => el.textContent),
        "false",
      );
      // Once a native gesture navigates, receipt must contain no document data.
      for (const command of ["browser_click", "browser_press"] as const) {
        await page.evaluate(() => {
          const button = document.querySelector("#button") as HTMLButtonElement;
          button.onclick = () => {
            location.hash = "submitted";
          };
          button.focus();
        });
        const gesture = await run(
          command,
          command === "browser_click"
            ? { selector: "#button" }
            : { url: first, key: "Enter" },
        );
        assertEquals(gesture, "Done.");
        assertEquals(page.url(), first + "#submitted");
        assert((await tools.navigate(first)).ok);
      }
      await call("browser_reload");
      assert((await tools.navigate(second)).ok);
      assertStringIncludes(
        (await run("browser_go_back", { url: origin + "/elsewhere" }))!,
        "Error:",
      );
      await call("browser_go_back");
      assertEquals(page.url(), first);
      await call("browser_go_forward", { url: second });
      assertEquals(page.url(), second);
      const selectedTabGrants: (() => boolean)[] = [];
      const beforeSwitch = await run("browser_console", { url: second }, {
        bindResponseSource: (verify) => selectedTabGrants.push(verify),
      });
      assert(
        beforeSwitch && !beforeSwitch.startsWith("Error:"),
        beforeSwitch ?? "",
      );
      const newTab = JSON.parse(await call("browser_tab_new"));
      assert(newTab.tab !== tabs.active);
      const outsider = await page.browserContext().newPage();
      try {
        assertEquals(
          JSON.parse((await run("browser_tab_list", {}))!).tabs.length,
          2,
        );
        assertStringIncludes(
          (await run("browser_tab_select", { tab: "unknown", url: first }))!,
          "Error:",
        );
        await call("browser_tab_select", { tab: tabs.active, url: second });
        assert(selectedTabGrants.some((verify) => !verify()));
        domainAllowed = false;
        assert(
          !((await run("browser_tab_close", { tab: newTab.tab }))!).startsWith(
            "Error:",
          ),
        );
        domainAllowed = true;
        assert(!outsider.isClosed());
      } finally {
        await outsider.close();
      }
      let retainedSource: (() => boolean) | undefined;
      const pageRead = await run("browser_snapshot", {}, {
        bindResponseSource: (verify) => {
          retainedSource = verify;
        },
      });
      assert(pageRead?.includes("Visible sample"));
      assert(retainedSource?.());
      let screenshotSent = false;
      const provider = {
        complete() {
          screenshotSent = true;
          throw new Error("unexpected provider");
        },
      } as unknown as import("../../../src/core/types/llm.ts").LlmProvider;
      const standalone = createBrowserToolExecutor({
        tools,
        visionProvider: provider,
      });
      assertStringIncludes(
        (await standalone("browser_describe", {}))!,
        "Error:",
      );
      assertEquals(screenshotSent, false);
      const describe = () =>
        run("browser_describe", {}, {
          describeBrowserPage(_prompt, screenshot, current) {
            assert(current() && atob(screenshot).startsWith("\x89PNG"));
            screenshotSent = true;
            return Promise.resolve("fresh picture");
          },
        });
      assertEquals(await describe(), "fresh picture");
      domainAllowed = false;
      assertEquals(retainedSource?.(), false);
      screenshotSent = false;
      assertStringIncludes((await describe())!, "Error:");
      assertEquals(screenshotSent, false);
      for (
        const [name, args] of [
          ["browser_click", { selector: "#button" }],
          ["browser_wait", { timeout: 1 }],
          ["browser_snapshot", {}],
          ["browser_type", { selector: "#field", text: "unexpected" }],
          ["browser_select", { selector: "#field", value: "value" }],
          ["browser_scroll", { direction: "down" }],
        ] as const
      ) assertStringIncludes((await run(name, args))!, "Error:");
      domainAllowed = true;
      const slow = run("browser_wait", { timeout: 80 });
      setTimeout(() => {
        domainAllowed = false;
      }, 15);
      assertStringIncludes((await slow)!, "Error:");
      domainAllowed = true;
      taint = "INTERNAL";
      assertStringIncludes(
        (await run("browser_pdf", { url: second }))!,
        "Error:",
      );
      taint = "PUBLIC";
      const denied = await run("browser_pdf", { url: second }, {
        isDispatchCurrent: () => false,
      });
      assertStringIncludes(denied!, "Error:");
    } finally {
      await manager.close("page-tests");
      await server.shutdown();
      await Deno.remove(dir, { recursive: true });
    }
  },
});
