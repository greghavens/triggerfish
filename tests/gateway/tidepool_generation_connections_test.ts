import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import puppeteer from "puppeteer-core";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import { requestGeneratedMesh } from "../../src/agent/providers/generation.ts";
import { HUNYUAN3D_MODEL } from "../../src/core/generation_config.ts";
import { createMemorySecretStore } from "../../src/core/secrets/keychain/keychain.ts";
import { saveGenerationConnection } from "../../src/gateway/startup/services/generation_connection_setup.ts";
import { createMessageStore } from "../../src/core/conversation/mod.ts";
import { isGeneratedImage } from "../../src/core/image/generated_image.ts";
import { createPolicyEngine } from "../../src/core/policy/engine.ts";
import { createHookRunner } from "../../src/core/policy/hooks/hooks.ts";
import { createMemoryStorage } from "../../src/core/storage/memory.ts";
import {
  type ChannelId,
  createSession,
  type UserId,
} from "../../src/core/types/session.ts";
import { createChatSession } from "../../src/gateway/chat.ts";
import { readNamedConversationContext } from "../../src/gateway/named_conversation_turns.ts";
import { createOrchestratorFactory } from "../../src/gateway/startup/factory/orchestrator_factory.ts";
import { registerTidepoolChats } from "../../src/gateway/startup/services/tidepool_chats.ts";
import { CANVAS_STL_PATH } from "../../src/tools/tidepool/canvas_protocol.ts";
import { createCanvasStlStore } from "../../src/tools/tidepool/canvas_stl.ts";
import { loadCanvasWorkspace } from "../../src/tools/tidepool/canvas_workspace.ts";
import { createA2UIHost } from "../../src/tools/tidepool/host/host.ts";

const raster =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
const referenceRaster =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAD0lEQVR4nGNg+M8AQhAKABvyA/1tVLjHAAAAAElFTkSuQmCC";

function triangleGlb(
  baseColor?: readonly [number, number, number, number],
  textureUri?: string,
  bufferImageMime?: string,
): Uint8Array<ArrayBuffer> {
  const document = JSON.stringify({
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{
      primitives: [{
        attributes: { POSITION: 0 },
        ...((baseColor || textureUri) && { material: 0 }),
      }],
    }],
    ...((baseColor || textureUri) && {
      materials: [{
        pbrMetallicRoughness: {
          ...(baseColor && { baseColorFactor: baseColor }),
          ...(textureUri && { baseColorTexture: { index: 0 } }),
        },
      }],
    }),
    ...(textureUri &&
      { textures: [{ source: 0 }], images: [{ uri: textureUri }] }),
    ...(bufferImageMime && { images: [{ bufferView: 0, mimeType: bufferImageMime }] }),
    accessors: [{
      bufferView: 0,
      componentType: 5126,
      count: 3,
      type: "VEC3",
      min: [0, 0, 0],
      max: [1, 1, 0],
    }],
    bufferViews: [{ buffer: 0, byteLength: 36 }],
    buffers: [{ byteLength: 36 }],
  });
  const json = new TextEncoder().encode(
    document.padEnd(Math.ceil(document.length / 4) * 4),
  );
  const data = new Uint8Array(28 + json.length + 36);
  const view = new DataView(data.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, data.length, true);
  view.setUint32(12, json.length, true);
  view.setUint32(16, 0x4e4f534a, true);
  data.set(json, 20);
  view.setUint32(20 + json.length, 36, true);
  view.setUint32(24 + json.length, 0x004e4942, true);
  view.setFloat32(28 + json.length + 12, 1, true);
  view.setFloat32(28 + json.length + 28, 1, true);
  return data;
}

const chrome = Deno.env.get("TRIGGERFISH_TEST_CHROME");
Deno.test("Local Hunyuan requests textures and accepts embedded raster texture data", async () => {
  const textured = triangleGlb(undefined, "data:image/png;base64," + raster);
  let mesh = textured;
  const service = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      assertEquals(await request.json(), {
        image: raster,
        output_format: "glb",
        num_inference_steps: 20,
        texture: true,
      });
      return new Response(mesh);
    },
  );
  try {
    const generate = () =>
      requestGeneratedMesh(
        {
          protocol: "hunyuan3d",
          model: HUNYUAN3D_MODEL,
          endpoint: `http://127.0.0.1:${service.addr.port}/generate`,
        },
        "",
        new AbortController().signal,
        () => true,
        { data: raster, media_type: "image/png" },
        true,
      );
    assertEquals(await generate(), {
      data: textured.toBase64(),
      colorSources: ["base-color textures"],
    });
    mesh = triangleGlb(undefined, undefined, "image/svg+xml");
    await assertRejects(generate, Error, "requires embedded binary geometry and raster textures");
    mesh = triangleGlb(undefined, "https://texture.invalid/example.png");
    await assertRejects(
      generate,
      Error,
      "requires embedded binary geometry and raster textures",
    );
  } finally {
    await service.shutdown();
  }
});

Deno.test("A custom GLB endpoint receives the text prompt and selected model", async () => {
  const mesh = triangleGlb([0.8, 0.1, 0.04, 1]);
  const service = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      assertEquals(new URL(request.url).pathname, "/mesh");
      assertEquals(request.headers.get("authorization"), "Bearer fixture-key");
      assertEquals(await request.json(), {
        model: "fixture-mesh",
        prompt: "A triangle",
      });
      return new Response(mesh);
    },
  );
  try {
    assertEquals(
      await requestGeneratedMesh(
        {
          protocol: "glb",
          endpoint: `http://127.0.0.1:${service.addr.port}/mesh`,
          model: "fixture-mesh",
          apiKey: "fixture-key",
        },
        "A triangle",
        new AbortController().signal,
        () => true,
      ),
      { data: mesh.toBase64(), colorSources: ["material base colors"] },
    );
  } finally {
    await service.shutdown();
  }
});

Deno.test("Tencent Cloud still submits signed jobs and downloads only GLBs from Tencent COS", async () => {
  const mesh = triangleGlb();
  const endpoint = "https://hunyuan.intl.tencentcloudapi.com/";
  const asset =
    "https://fixture.cos.eu-frankfurt.tencentcos.cn/mesh.glb?q-signature=fixture";
  const auth =
    "TC3-HMAC-SHA256 Credential=FixtureId123/2026-11-03/hunyuan/tc3_request, SignedHeaders=content-type;host, Signature=";
  const jobId = "1422504058612350976";
  let resultUrl = asset;
  let downloads = 0;
  const originalNow = Date.now;
  const originalResolve = Deno.resolveDns;
  const originalFetch = globalThis.fetch;
  Date.now = () => 1793746800_000;
  Deno.resolveDns = ((host: string, type: Deno.RecordType) => {
    assert(
      [new URL(endpoint).hostname, new URL(asset).hostname].includes(host),
    );
    assert(type === "A" || type === "AAAA");
    return Promise.resolve(type === "A" ? ["8.8.8.8"] : []);
  }) as typeof originalResolve;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url === asset) {
      assertEquals(request.method, "GET");
      assertEquals([...request.headers], []);
      downloads += 1;
      return new Response(mesh);
    }
    assertEquals(request.url, endpoint);
    assertEquals(request.method, "POST");
    assertEquals(request.headers.get("x-tc-region"), "eu-frankfurt");
    const action = request.headers.get("x-tc-action");
    if (action === "SubmitHunyuanTo3DProJob") {
      assertEquals(
        request.headers.get("authorization"),
        auth +
          "bc20f93452ac6b99071f713e22d5806e4728064ee400fdb05976ca78d8bb749c",
      );
      assertEquals(await request.json(), {
        Model: "3.1",
        Prompt: "A simple triangle",
        GenerateType: "Geometry",
      });
      return Response.json({ Response: { JobId: jobId } });
    }
    assertEquals(action, "QueryHunyuanTo3DProJob");
    assertEquals(
      request.headers.get("authorization"),
      auth + "38fd46cab8a44b43dd6310633811dcd6a9d631aa9317384e98709f1df540825f",
    );
    assertEquals(await request.json(), { JobId: jobId });
    return Response.json({
      Response: {
        Status: "DONE",
        ResultFile3Ds: [{ Type: "GLB", Url: resultUrl }],
      },
    });
  };
  const generate = () =>
    requestGeneratedMesh(
      {
        protocol: "tencent-hunyuan",
        model: "3.1",
        secretId: "FixtureId123",
        secretKey: "FixtureKey123",
        region: "eu-frankfurt",
      },
      "A simple triangle",
      new AbortController().signal,
      () => true,
    );
  try {
    assertEquals(await generate(), { data: mesh.toBase64(), colorSources: [] });
    resultUrl =
      "https://fixture.cos.eu-frankfurt.tencentcos.cn.example/mesh.glb";
    await assertRejects(
      generate,
      Error,
      "Tencent did not return a valid GLB download.",
    );
    assertEquals(downloads, 1);
  } finally {
    Date.now = originalNow;
    Deno.resolveDns = originalResolve;
    globalThis.fetch = originalFetch;
  }
});

Deno.test({
  name:
    "A text-only Tidepool chat uses a local image generator and Hunyuan3D and previews its GLB",
  ignore: !chrome,
  async fn() {
    const root = await Deno.makeTempDir();
    const storage = createMemoryStorage();
    const registry = createProviderRegistry();
    const mesh = triangleGlb();
    const downloadPath = join(root, "downloads");
    await Deno.mkdir(downloadPath);
    const requests: unknown[] = [];
    const service = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      async (request) => {
        const path = new URL(request.url).pathname;
        const body = await request.json();
        requests.push([path, request.headers.get("Authorization"), body]);
        return path === "/v1/images/generations"
          ? Response.json({ data: [{ b64_json: raster }] })
          : new Response(mesh, {
            headers: { "Content-Type": "model/gltf-binary" },
          });
      },
    );
    const imagePrompt = "A blue circle";
    const meshPrompt = "A simple triangle";
    const inspectionQuestion = "Inspect the saved mesh";
    const visionResult = "Fixture vision sees a triangle in both views.";
    const stlQuestion = "Show the STL fixtures.";
    const binaryStl = new Uint8Array(134);
    const stlView = new DataView(binaryStl.buffer);
    stlView.setUint32(80, 1, true);
    for (const offset of [92, 108, 124]) stlView.setFloat32(offset, 1, true);
    const asciiStl = new TextEncoder().encode(
      "solid triangle\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\n" +
        "vertex 0 1 0\nendloop\nendfacet\nendsolid triangle\n",
    );
    const progress = [
      "The binary triangle is ready to preview.",
      "The ASCII triangle is ready too.",
    ];
    const stlFinish = Promise.withResolvers<void>();
    let stlCalls = 0;
    let inspected = false;
    const usage = { inputTokens: 10, outputTokens: 5 };
    registry.register({
      name: "fixture",
      model: "text-only",
      supportsStreaming: false,
      complete(messages, tools, options) {
        if (options.requestPurpose === "chat-title") {
          return Promise.resolve({
            content: "Generation",
            usage,
            toolCalls: [],
          });
        }
        const user = messages.findLast(({ role }) => role === "user");
        const userContent = JSON.stringify(user?.content);
        if (userContent.includes("Generate a mesh of a triangle.")) {
          assert(
            String(messages[0].content).includes(
              "For requests to generate a 3D mesh, default to the configured generate_mesh tool.",
            ),
          );
        }
        if (userContent.includes(stlQuestion)) {
          const index = stlCalls++;
          if (index > 0) {
            const receipt = String(messages.at(-1)?.content);
            assert(/Output ID [0-9a-f-]{36}\.$/.test(receipt), receipt);
          }
          if (index === 2) {
            return stlFinish.promise.then(() => ({
              content: "Both STL previews are ready.",
              usage,
              toolCalls: [],
            }));
          }
          const name = "tidepool_render_file";
          assert(JSON.stringify(tools).includes(`"name":"${name}"`));
          return Promise.resolve({
            content: "<thinking>Private fixture text</thinking>" +
              progress[index],
            usage,
            toolCalls: [{
              id: "stl-" + index,
              type: "function",
              function: {
                name,
                arguments: JSON.stringify(index
                  ? {
                    label: "ASCII triangle",
                    filename: "ascii.stl",
                    mime: "model/stl",
                    data: asciiStl.toBase64(),
                    files: null,
                  }
                  : { filename: "scratch/binary.STL" }),
              },
            }],
          });
        }
        if (userContent.includes("Inspect these two rendered views")) {
          assert(Array.isArray(user?.content));
          const image = user.content.find((block) => block.type === "image");
          assertEquals(image?.source.media_type, "image/jpeg");
          assert(isGeneratedImage(image?.source));
          assertEquals(tools, []);
          inspected = true;
          return Promise.resolve({
            content: visionResult,
            usage,
            toolCalls: [],
          });
        }
        const transcript = JSON.stringify(messages);
        assert(!transcript.includes(raster));
        assert(!transcript.includes(mesh.toBase64()));
        if (userContent.includes(inspectionQuestion)) {
          const last = messages.at(-1);
          if (last?.role === "tool") {
            assert(
              String(last.content).includes(visionResult),
              String(last.content),
            );
            return Promise.resolve({
              content: visionResult,
              usage,
              toolCalls: [],
            });
          }
          const name = "inspect_canvas_mesh";
          assert(JSON.stringify(tools).includes(`"name":"${name}"`));
          return Promise.resolve({
            content: "",
            usage,
            toolCalls: [{
              type: "function",
              id: "inspect-triangle",
              function: { name, arguments: "{}" },
            }],
          });
        }
        if (transcript.includes("Generated a GLB mesh")) {
          assert(
            transcript.includes(
              "The file contains no recorded surface colors.",
            ),
          );
          assert(transcript.includes("Its visual appearance is unverified."));
          return Promise.resolve({
            content: "The mesh is ready.",
            usage,
            toolCalls: [],
          });
        }
        const isMesh = userContent.includes("triangle");
        const name = isMesh ? "generate_mesh" : "generate_image";
        assert(JSON.stringify(tools).includes(`"name":"${name}"`));
        return Promise.resolve({
          content: "",
          usage,
          toolCalls: [{
            type: "function",
            id: isMesh ? "mesh" : "image",
            function: {
              name,
              arguments: JSON.stringify(
                userContent.includes("attached") ? {} : {
                  prompt: isMesh ? meshPrompt : imagePrompt,
                },
              ),
            },
          }],
        });
      },
    });
    registry.setDefault("fixture");
    const hookRunner = createHookRunner(createPolicyEngine());
    const key = crypto.randomUUID();
    const messages = createMessageStore(storage);
    const ownerChat = createChatSession({
      session: createSession({
        userId: "owner" as UserId,
        channelId: "tidepool" as ChannelId,
      }),
      messageStore: messages,
      providerRegistry: registry,
      hookRunner,
    });
    const canvasStls = createCanvasStlStore(join(root, "canvas-stl"));
    const host = createA2UIHost({
      sessionKey: key,
      chatSession: ownerChat,
      canvasStls,
    });
    const origin = "http://127.0.0.1:" + service.addr.port;
    registerTidepoolChats({
      baseDir: root,
      host,
      canvasStls,
      storage,
      registry,
      hookRunner,
      messages,
      ownerChat,
      mainModel: () => "default",
      factory: createOrchestratorFactory(
        {
          models: {
            primary: { provider: "openai", model: "text-only" },
            providers: { openai: { apiKey: "fixture" } },
            image_generation: {
              endpoint: origin + "/v1/images/generations",
              model: "fixture-image",
              apiKey: "fixture-image-key",
            },
            mesh_generation: {
              protocol: "hunyuan3d",
              endpoint: origin + "/generate",
              model: HUNYUAN3D_MODEL,
              apiKey: "fixture-mesh-key",
            },
          },
          channels: {},
          classification: { mode: "personal" },
        },
        root,
        undefined,
        storage,
      ),
    });
    let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;
    try {
      await host.start(0);
      browser = await puppeteer.launch({
        executablePath: chrome,
        args: [
          "--no-sandbox",
          "--use-angle=swiftshader",
          "--enable-unsafe-swiftshader",
        ],
      });
      const page = await browser.newPage();
      const browserSession = await page.createCDPSession();
      await browserSession.send("Browser.setDownloadBehavior", {
        behavior: "allow",
        downloadPath,
      });
      await page.setViewport({ width: 1440, height: 800 });
      await page.goto(`http://127.0.0.1:${host.port}/?key=${key}`);
      await page.locator(".new-chat").click();
      await page.waitForSelector(
        '[role="tab"][aria-selected="true"]:not([data-chat="owner"])',
      );

      const say = async (text: string) => {
        await page.locator("textarea").fill(text);
        await page.focus("textarea");
        await page.keyboard.press("Enter");
      };
      await say("Generate an image of a blue circle.");
      await page.waitForFunction(() =>
        document.querySelector<HTMLImageElement>(".message.assistant img")
          ?.naturalWidth === 1
      );
      await say("Generate a mesh of a triangle.");
      await page.waitForFunction(() =>
        document.querySelector(".message-list")?.textContent?.includes(
          "The mesh is ready.",
        )
      );
      const livePreview = await page.waitForSelector(
        '.mesh-preview[data-preview="ready"] canvas',
        { visible: true },
      );
      assert(livePreview);
      for (const [width, height] of [[960, 660], [580, 540], [1440, 800]]) {
        const before = await livePreview.evaluate((canvas) => ({
          width: canvas.clientWidth,
          height: canvas.clientHeight,
          buffer: [canvas.width, canvas.height],
        }));
        await page.setViewport({ width, height });
        await page.waitForFunction((canvas, before) => canvas.isConnected &&
          (canvas.clientWidth !== before.width || canvas.clientHeight !== before.height),
          {}, livePreview, before);
        assertEquals(
          await livePreview.evaluate((canvas) => [canvas.width, canvas.height]),
          before.buffer,
        );
        assert(await livePreview.evaluate(async (canvas) => {
          await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
          const pixels = canvas.getContext("2d")?.getImageData(0, 0, canvas.width, canvas.height).data;
          return pixels?.some((value, index) => index % 4 === 3 && value > 0);
        }));
        await page.waitForSelector(".nav-bar");
      }

      for (const width of [1440, 580]) {
        await page.setViewport({ width, height: 800 });
        if (width === 580) {
          await page.reload();
          const summary = await page.waitForSelector(".session-panel summary", {
            visible: true,
          });
          await summary!.focus();
          await page.keyboard.press("Enter");
          const item = await page.waitForSelector(
            '.session-panel details button[title="Generated mesh"]',
            { visible: true },
          );
          await item!.focus();
          await page.keyboard.press("Enter");
        }
        const preview = await page.waitForSelector(
          '.mesh-preview[data-preview="ready"] canvas',
          {
            visible: true,
          },
        );
        assert(preview);
        await preview.focus();
        assert(
          await preview.evaluate((canvas) => canvas === document.activeElement),
        );
        const before = await preview.screenshot();
        await page.keyboard.press("ArrowLeft");
        await page.keyboard.press("+");
        const after = await preview.screenshot();
        assert(
          before.some((byte, index) => after[index] !== byte),
          "Keyboard controls change the rendered mesh",
        );
        await page.keyboard.press("Home");
        const link = await page.waitForSelector(
          '.mesh-preview a[download="mesh.glb"]',
          {
            visible: true,
          },
        );
        assert(link);
        await link.focus();
        assert(
          await link.evaluate((a) => a === document.activeElement),
        );
        await page.keyboard.press("Enter");
        const downloaded = join(downloadPath, "mesh.glb");
        let received: Uint8Array | undefined;
        for (let attempt = 0; attempt < 100; attempt++) {
          try {
            received = await Deno.readFile(downloaded);
            break;
          } catch (error) {
            if (!(error instanceof Deno.errors.NotFound)) throw error;
            await new Promise((resolve) => setTimeout(resolve, 30));
          }
        }
        assertEquals(received, mesh);
        await Deno.remove(downloaded);
        await page.locator('button[aria-label="Collapse Canvas"]').click();
        await page.waitForFunction(() =>
          !document.querySelector(".mesh-preview canvas")
        );
        const expand = await page.waitForSelector(
          'button[aria-label="Expand Canvas"]',
          { visible: true },
        );
        await expand!.focus();
        await page.keyboard.press("Enter");
        await page.waitForSelector(
          '.mesh-preview[data-preview="ready"] canvas',
          { visible: true },
        );
      }
      await page.setViewport({ width: 1440, height: 800 });
      await say(inspectionQuestion);
      await page.waitForFunction(
        (expected) =>
          Array.from(document.querySelectorAll(".message.assistant")).some((
            message,
          ) => message.textContent?.includes(expected)),
        {},
        visionResult,
      );
      assert(inspected);
      const chatId = await page.$eval(
        '[role="tab"][aria-selected="true"][data-chat]',
        (element) => element.getAttribute("data-chat"),
      );
      assert(chatId);
      const { contextId, taint } = await readNamedConversationContext(
        storage,
        chatId,
      );
      const workspace = join(
        root,
        "workspaces",
        "owner-chat-" + contextId,
        taint.toLowerCase(),
      );
      const source = join(workspace, "scratch", "binary.STL");
      await Deno.writeFile(source, binaryStl);
      const outside = join(root, "outside.stl");
      await Deno.writeFile(outside, binaryStl);
      assert(!(await canvasStls.save(workspace, outside)).ok);
      const stlResponse = page.waitForResponse((response) =>
        new URL(response.url()).pathname.startsWith(CANVAS_STL_PATH)
      );
      await say(stlQuestion);
      const stlMessages = () =>
        page.$$eval(
          ".message.assistant:not(.streaming) .message-content",
          (items) => items.map((item) => item.textContent?.trim()).slice(-2),
        );
      await page.waitForSelector(
        '.mesh-preview[data-preview="ready"] a[download="ascii.stl"]',
      );
      const binary = await stlResponse;
      assertEquals(binary.status(), 200);
      const denied = await fetch(binary.url());
      assertEquals(denied.status, 401);
      await denied.body?.cancel();
      const saved = loadCanvasWorkspace(
        await storage.get("tidepool:canvas:" + contextId),
      );
      const reference = saved.active.map(({ message }) => message).find((
        message,
      ) =>
        message.type === "canvas_render_file" &&
        message.filename === "binary.STL"
      );
      assert(reference?.type === "canvas_render_file" && reference.fileId);
      assertEquals(reference.data, undefined);
      await Deno.remove(source);
      assertEquals(await stlMessages(), progress);
      assertEquals(await page.$(".message.streaming"), null);
      const canvas = await page.waitForSelector(
        '.mesh-preview[data-preview="ready"] canvas',
      );
      await canvas!.focus();
      const before = await canvas!.screenshot();
      await page.keyboard.press("ArrowUp");
      const after = await canvas!.screenshot();
      assert(before.some((value, index) => after[index] !== value));
      stlFinish.resolve();
      await page.waitForFunction(() =>
        document.body.textContent?.includes("Both STL previews are ready.")
      );
      await page.setViewport({ width: 580, height: 800 });
      await page.reload();
      await page.waitForFunction(() =>
        document.body.textContent?.includes("Both STL previews are ready.")
      );
      assertEquals(
        await page.$$eval(
          ".message.assistant:not(.streaming) .message-content",
          (items) => items.map((item) => item.textContent?.trim()).slice(-3),
        ),
        [...progress, "Both STL previews are ready."],
      );
      const stlSummary = await page.waitForSelector(".session-panel summary", {
        visible: true,
      });
      await stlSummary!.focus();
      await page.keyboard.press("Enter");
      const binaryItem = await page.waitForSelector(
        '.session-panel details button[title="binary.STL"]',
        { visible: true },
      );
      await binaryItem!.focus();
      await page.keyboard.press("Enter");
      const stlLink = await page.waitForSelector(
        '.mesh-preview[data-preview="ready"] a[download="binary.STL"]',
        { visible: true },
      );
      assertEquals(
        await stlLink!.evaluate(async (link) =>
          Array.from(
            new Uint8Array(
              await (await fetch((link as HTMLAnchorElement).href))
                .arrayBuffer(),
            ),
          )
        ),
        Array.from(binaryStl),
      );
      await page.setViewport({ width: 1440, height: 800 });
      const recovery = new URL(page.url());
      recovery.searchParams.set("canvasRecovery", "1");
      await page.goto(recovery.href);
      await page.waitForFunction(() =>
        document.body.textContent?.includes("Both STL previews are ready.")
      );
      const recoveryToggle = await page.waitForSelector(
        'button[aria-label="Expand Canvas"]',
        { visible: true },
      );
      assertEquals(await page.$(".mesh-preview canvas"), null);
      await recoveryToggle!.focus();
      await page.keyboard.press("Enter");
      await page.waitForSelector('.mesh-preview[data-preview="ready"] canvas', { visible: true });
      const tab = '[role="tab"][aria-selected="true"][data-chat]';
      const previousChat = await page.$eval(
        tab,
        (element) => element.getAttribute("data-chat"),
      );
      await page.locator(".new-chat").click();
      await page.waitForFunction(
        (id, selector) =>
          document.querySelector(selector)?.getAttribute("data-chat") !== id &&
          document.querySelector(selector)?.getAttribute("data-chat") !==
            "owner",
        {},
        previousChat,
        tab,
      );
      const referenceFile = join(root, "triangle.png");
      await Deno.writeFile(
        referenceFile,
        Uint8Array.fromBase64(referenceRaster),
      );
      const picker = await page.waitForSelector('input[type="file"][multiple]');
      await picker!.uploadFile(referenceFile);
      await page.waitForSelector(".draft-previews img");
      await say("Make a mesh from the attached triangle image.");
      await page.waitForFunction(() =>
        document.querySelector(".message-list")?.textContent?.includes(
          "The mesh is ready.",
        )
      );
      const referencePrompt =
        (requests[1] as [string, string, { prompt: string }])[2].prompt;
      assert(referencePrompt.startsWith(meshPrompt + "\n\n"));
      assert(referencePrompt.includes("single-image 3D reconstruction"));
      assertEquals(requests, [
        ["/v1/images/generations", "Bearer fixture-image-key", {
          model: "fixture-image",
          prompt: imagePrompt,
          n: 1,
        }],
        ["/v1/images/generations", "Bearer fixture-image-key", {
          model: "fixture-image",
          prompt: referencePrompt,
          n: 1,
        }],
        ["/generate", "Bearer fixture-mesh-key", {
          image: raster,
          output_format: "glb",
          num_inference_steps: 20,
        }],
        ["/generate", "Bearer fixture-mesh-key", {
          image: referenceRaster,
          output_format: "glb",
          num_inference_steps: 20,
        }],
      ]);
    } finally {
      stlFinish.resolve();
      await browser?.close();
      await host.stop();
      await service.shutdown();
      await storage.close();
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test("successful image credential rotation retires only the previous owned key", async () => {
  const dir = await Deno.makeTempDir();
  const path = join(dir, "triggerfish.yaml");
  const secrets = createMemorySecretStore();
  const update = (apiKey: string) => saveGenerationConnection(path, {
    purpose: "image_generation", provider: "openai", model: "fixture", apiKey,
  }, secrets, () => true);
  try {
    await Deno.writeTextFile(path, JSON.stringify({
      models: { primary: { provider: "ollama", model: "fixture" } }, channels: {},
    }));
    assert((await update("first")).ok);
    const first = await secrets.listSecrets();
    assert(first.ok && first.value.length === 1);
    assert((await update("second")).ok);
    const second = await secrets.listSecrets();
    assert(second.ok && second.value.length === 1);
    assert(first.value[0] !== second.value[0]);
    assertEquals(await secrets.getSecret(second.value[0]), { ok: true, value: "second" });
  } finally { await Deno.remove(dir, { recursive: true }); }
});

Deno.test("STL cleanup preserves live, restorable and project snapshots", async () => {
  const dir = await Deno.makeTempDir();
  const storage = createMemoryStorage();
  try {
    const ids = Array.from({ length: 5 }, () => crypto.randomUUID());
    for (const id of ids) await Deno.writeTextFile(join(dir, id), "snapshot");
    const output = (fileId: string) => ({ type: "canvas_render_file", fileId });
    const item = (id: string) => ({ message: output(id) });
    await storage.set(
      "tidepool:canvas:live",
      JSON.stringify({ active: [item(ids[0])], history: [] }),
    );
    await storage.set(
      "tidepool:owner-canvas:owner",
      JSON.stringify({ active: [], history: [item(ids[1])] }),
    );
    await storage.set(
      "tidepool:project-output:P:R",
      JSON.stringify(output(ids[2])),
    );
    await storage.set(
      "tidepool:canvas:deleted",
      JSON.stringify({ active: [item(ids[3])], history: [] }),
    );
    const stls = createCanvasStlStore(dir);
    await stls.collectOrphans(
      storage,
      () => Promise.resolve(new Set(["live"])),
    );
    const remaining = [];
    for await (const entry of Deno.readDir(dir)) remaining.push(entry.name);
    assertEquals(remaining.sort(), ids.slice(0, 3).sort());
  } finally {
    await Deno.remove(dir, { recursive: true });
    await storage.close();
  }
});
