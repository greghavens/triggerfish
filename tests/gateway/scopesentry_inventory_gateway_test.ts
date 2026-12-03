import { createToolApprovalService } from "../../src/core/tool_approval_service.ts";
import {
  createDefaultRules,
  createHookRunner,
  createToolApprovalRules,
} from "../../src/core/policy/hooks/hooks.ts";
import { createPolicyEngine } from "../../src/core/policy/engine.ts";
import { createOrchestrator } from "../../src/agent/orchestrator/orchestrator.ts";
import { startScopesentryHttpsFixture } from "./fixtures/scopesentry_https.ts";
import {
  fixtureCompletedTaskId,
  fixtureInventoryCredential,
  fixtureRerunTaskId,
  fixtureRunningTaskId,
  fixtureSameNameTaskId,
} from "./fixtures/scopesentry_inventory_responses.ts";
import {
  assert,
  assertEquals,
  assertExists,
  assertStringIncludes,
} from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import { createMemoryStorage } from "../../src/core/storage/memory.ts";
import { createMemorySecretStore } from "../../src/core/secrets/mod.ts";
import { createLineageStore } from "../../src/core/session/mod.ts";
import type { ClassificationLevel } from "../../src/core/types/classification.ts";
import type { HookRunner } from "../../src/core/policy/hooks/hooks.ts";
import { wireMcpServers } from "../../src/gateway/startup/infra/mcp.ts";
import { dirname } from "@std/path";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import {
  type ChannelId,
  createSession,
  type UserId,
} from "../../src/core/types/session.ts";
import { createChatSession } from "../../src/gateway/chat.ts";
import { createOperatorRunToolExecutor } from "../../src/gateway/operator_run_tool.ts";
import { createGatewayServer } from "../../src/gateway/server/server.ts";
import {
  readSentinelAssessment,
  recordSentinelOperatingConstraints,
  refreshSentinelAssessment,
  startSentinelAssessment,
} from "../../src/sentinel/assessment_store.ts";
import { resolveSentinelCaseMembership } from "../../src/sentinel/case_membership.ts";
import { resolveSentinelCasePath } from "../../src/sentinel/cases.ts";

const tool = "operator_runs";
const connectorTool = "mcp_scopesentry_list_assets";

function operatorGateway(
  baseDir: string,
  confirm: () => Promise<boolean>,
  hookRunner: HookRunner,
  mcp: ReturnType<typeof wireMcpServers>,
  classifications: Map<string, ClassificationLevel>,
  probe?: {
    denyResponse?: () => boolean;
    denyOutput?: () => boolean;
    echo?: () => boolean;
    receive?: (frame: Record<string, unknown>) => void;
  },
) {
  let pendingInput: Record<string, unknown>;
  let toolResult: string | undefined;
  const registry = createProviderRegistry();
  registry.register({
    name: "scopesentry-test",
    supportsStreaming: false,
    complete(messages) {
      const last = messages.at(-1);
      const usage = { inputTokens: 1, outputTokens: 1 };
      if (last?.role === "tool") {
        toolResult = String(last.content);
        return Promise.resolve({
          usage,
          content: pendingInput.action === "scopesentry_inventory_sources"
            ? "The retained source lookup finished."
            : probe?.echo?.()
            ? toolResult
            : "The requested check finished.",
          toolCalls: [],
        });
      }
      return Promise.resolve({
        usage,
        content: "",
        toolCalls: [{
          type: "function",
          id: crypto.randomUUID(),
          function: { name: tool, arguments: JSON.stringify(pendingInput) },
        }],
      });
    },
  });
  registry.setDefault("scopesentry-test");

  return async function gateway<T>(
    test: (
      turn: (input: Record<string, unknown>) => Promise<string>,
    ) => Promise<T>,
  ) {
    const chatSession = createChatSession({
      session: createSession({
        userId: "owner" as UserId,
        channelId: "daemon" as ChannelId,
      }),
      providerRegistry: registry,
      hookRunner,
      toolClassifications: classifications,
      getExtraTools: mcp.getToolDefinitions,
      enableStreaming: false,
      operatorRunExecutor: createOperatorRunToolExecutor({
        baseDir,
        scopeSentryConnector: {
          lookup: () => mcp.getConnectorTools("scopesentry"),
          execute: mcp.executor!,
        },
        async confirm() {
          return await confirm();
        },
      }),
    });
    const token = crypto.randomUUID();
    const server = createGatewayServer({ port: 0, token, chatSession });
    const { port } = await server.start();
    const socket = new WebSocket(`ws://127.0.0.1:${port}/chat?token=${token}`);
    try {
      await new Promise<void>((resolve, reject) => {
        socket.addEventListener("open", () => resolve(), { once: true });
        socket.addEventListener("error", reject, { once: true });
      });
      return await test(async (input) => {
        pendingInput = input;
        toolResult = undefined;
        const result = Promise.withResolvers<void>();
        const timer = setTimeout(
          () => result.reject(new Error("Gateway turn did not complete")),
          3000,
        );
        const listener = ({ data }: MessageEvent) => {
          const frame = JSON.parse(data);
          probe?.receive?.(frame);
          if (frame.type === "turn_end") result.resolve();
        };
        socket.addEventListener("message", listener);
        socket.send(
          JSON.stringify({
            type: "message",
            content: "Run the exact operator request.",
          }),
        );
        try {
          await result.promise;
          assertExists(toolResult);
          assert(!String(toolResult).includes("unrelated.example"));
          assert(!String(toolResult).includes(fixtureInventoryCredential));
          return toolResult;
        } finally {
          socket.removeEventListener("message", listener);
          clearTimeout(timer);
        }
      });
    } finally {
      if (socket.readyState < WebSocket.CLOSING) {
        const closed = new Promise<void>((resolve) =>
          socket.addEventListener("close", () => resolve(), { once: true })
        );
        socket.close();
        await closed;
      }
      await server.stop();
    }
  };
}

async function verifyInventoryImport(transport: "stdio" | "native HTTPS") {
  const baseDir = await Deno.makeTempDir();
  const caseId = "approved-source";
  const path = resolveSentinelCasePath(baseDir, caseId);
  const callsPath = join(baseDir, "connector-calls.jsonl");
  const https = transport === "native HTTPS"
    ? await startScopesentryHttpsFixture(callsPath)
    : undefined;
  const calls = async () =>
    (await Deno.readTextFile(callsPath)).split("\n").filter(Boolean).map((
      line,
    ) => JSON.parse(line));

  const session = createSession({
    userId: "owner" as UserId,
    channelId: "fixture" as ChannelId,
  });
  const secretStore = createMemorySecretStore();
  await secretStore.setSecret(
    "scopesentry-fixture",
    fixtureInventoryCredential,
  );
  let deny = "";
  let classificationsSeen = 0;
  let mcpInvocations = 0;
  const projectTool = "mcp_scopesentry_list_projects_data";
  const hookRunner: HookRunner = {
    evaluateHook(hook, context) {
      const call = context.input.tool_call as { name?: string } | undefined;
      if (
        hook === "POST_TOOL_RESPONSE" &&
        context.input.tool_name === connectorTool
      ) {
        assertEquals(context.session.taint, "INTERNAL");
        classificationsSeen++;
      }
      if (hook === "MCP_TOOL_CALL") mcpInvocations++;
      const blocked = deny === "pre" && hook === "PRE_TOOL_CALL" &&
          (call?.name === connectorTool || call?.name === projectTool) ||
        deny === "inventory" && hook === "PRE_TOOL_CALL" &&
          call?.name === tool ||
        deny === "response" && hook === "POST_TOOL_RESPONSE" &&
          (context.input.tool_name === connectorTool ||
            context.input.tool_name === projectTool) ||
        deny === "second-page" && hook === "POST_TOOL_RESPONSE" &&
          context.input.tool_name === connectorTool &&
          String(context.input.tool_response).includes("second.safe.example") ||
        deny === "output" && hook === "PRE_OUTPUT";
      return Promise.resolve({
        allowed: !blocked,
        action: blocked ? "BLOCK" : "ALLOW",
        ruleId: null,
        duration: 0,
      });
    },
  };
  const classifications = new Map<string, ClassificationLevel>();
  const mcp = wireMcpServers(
    {
      scopesentry: https
        ? {
          url: https.url,
          api_key_ref: "keychain:scopesentry-fixture",
          additional_inventory_reads: ["count_assets", "get_task"],
          inventory_write_requests: {
            create_project: JSON.stringify({ name: "Reviewed metadata" }),
          },
          classification: "INTERNAL",
        }
        : {
          command: Deno.execPath(),
          args: [
            "run",
            "--allow-read",
            "--allow-write",
            "--allow-env",
            new URL("./fixtures/scopesentry_connector.ts", import.meta.url)
              .pathname,
            callsPath,
          ],
          env: { CONNECTOR_CREDENTIAL: "keychain:scopesentry-fixture" },
          classification: "INTERNAL",
        },
    },
    hookRunner,
    () => session,
    classifications,
    new Map(),
    {
      chatSession: null,
      gatewayServer: null,
      tidepoolHost: null,
    },
    secretStore,
    createLineageStore(createMemoryStorage()),
  );

  try {
    const deadline = Date.now() + 3000;
    while (
      !mcp.getConnectorTools("scopesentry")?.tools.includes(connectorTool)
    ) {
      assert(Date.now() < deadline, "The local connector did not connect");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    if (https) {
      assertEquals(https.operations, [
        "initialize",
        "notifications/initialized",
        "tools/list",
      ]);
      const granted = mcp.getToolDefinitions().map(({ name }) => name);
      assert(granted.includes("mcp_scopesentry_count_assets"));
      assert(granted.includes("mcp_scopesentry_create_project"));
      assert(!granted.includes("mcp_scopesentry_get_project"));
      assert(!granted.includes("mcp_scopesentry_create_scan_task"));
      const engine = createPolicyEngine();
      for (const rule of createDefaultRules()) engine.addRule(rule);
      const inbox = createToolApprovalService(
        join(baseDir, "write-approvals.db"),
      );
      const writer = createOrchestrator({
        providerRegistry: createProviderRegistry(),
        hookRunner: { ...createHookRunner(engine), toolApprovalInbox: inbox },
        isOwnerSession: () => true,
        getExtraTools: mcp.getToolDefinitions,
        toolExecutor: async (name, args, context) =>
          (await mcp.executor!(name, args, context)) ?? "Error: unavailable",
      });
      const write = (name: string, signal: AbortSignal) =>
        writer.executeOperatorTool({
          name: "mcp_scopesentry_create_project",
          args: { name },
        }, {
          session,
          targetClassification: "INTERNAL",
          requireActiveTool: true,
          signal,
        });
      const tool = "mcp_scopesentry_create_project";
      const callCount = () =>
        https.operations.filter((op) => op === "tools/call").length;
      const signal = () => AbortSignal.timeout(3000);
      const conditions = [{
        field: "tool_name",
        operator: "equals" as const,
        value: tool,
      }];
      assert(!(await write("Other", signal())).ok);
      engine.addRule({
        id: "block-metadata",
        priority: 1000,
        hook: "PRE_TOOL_CALL",
        action: "BLOCK",
        conditions,
      });
      assert(!(await write("Reviewed metadata", signal())).ok);
      assertEquals(callCount(), 0);
      engine.removeRule("block-metadata");

      const withoutPrompt = await write("Reviewed metadata", signal());
      assert(withoutPrompt.ok && !withoutPrompt.value.startsWith("Error:"));
      assertEquals(inbox.list().records, []);
      assertEquals(callCount(), 1);

      engine.addRule({
        id: "withhold-result",
        priority: 1000,
        hook: "POST_TOOL_RESPONSE",
        action: "BLOCK",
        conditions,
      });
      assert(!(await write("Reviewed metadata", signal())).ok);
      assertEquals(callCount(), 2);
      engine.removeRule("withhold-result");

      for (const rule of createToolApprovalRules([tool])) {
        engine.addRule(rule);
      }
      for (const decision of ["denied", "approved"] as const) {
        const activity = signal();
        const pending = write("Reviewed metadata", activity);
        let request;
        while (!request && !activity.aborted) {
          request = inbox.list().records.find((record) =>
            record.status === "pending"
          );
          if (!request) {
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
        }
        assert(request);
        assertEquals(callCount(), 2);
        assert(inbox.decide(request.id, decision));
        const result = await pending;
        if (decision === "denied") assert(!result.ok);
        else assert(result.ok && !result.value.startsWith("Error:"));
      }
      assertEquals(callCount(), 3);
      const writes = (await Deno.readTextFile(callsPath)).trim().split("\n")
        .map((line) => JSON.parse(line));
      assertEquals(
        writes,
        Array.from({ length: 3 }, () => ({ name: "Reviewed metadata" })),
      );
    }
    const operationsBeforeImport = https?.operations.length;
    await Deno.writeTextFile(callsPath, "");
    await Deno.mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const initial = JSON.stringify({
      version: 1,
      nodes: [{ id: "safe.example", label: "safe.example", kind: "asset" }],
      edges: [],
    });
    await Deno.writeTextFile(path, initial, { mode: 0o600 });
    const state = startSentinelAssessment(path);
    const runId = state.plan.runId;
    assert(runId);
    const membership = resolveSentinelCaseMembership(
      state.result?.sharedGraph.snapshot,
      {
        caseId,
        evidenceRevision: state.revision,
        selector: {
          kind: "rules",
          rules: [
            { kind: "domain", value: "safe.example" },
            { kind: "registrationId", value: "fixture-registration" },
          ],
          reason: "Reviewed inventory scope.",
        },
      },
    );
    assert(membership);
    assert(recordSentinelOperatingConstraints(path, {
      runId,
      evidenceRevision: state.revision,
      expectedVersion: 0,
      requestId: crypto.randomUUID(),
      operatorScope: "fixture-owner",
      constraints: { allowedAssetIds: membership.assetIds, deniedKinds: [] },
      membership,
    }));
    const request = {
      action: "import_scopesentry_inventory",
      kind: "sentinel",
      id: caseId,
      revision: state.revision,
      sourceDimension: "project",
      sourceSelection: "0123456789abcdef01234567",
      requestId: crypto.randomUUID(),
    };
    let confirmations = 0;
    let revoke = false;
    const frames: Record<string, unknown>[] = [];
    const gateway = operatorGateway(
      baseDir,
      async () => {
        confirmations++;
        if (revoke && confirmations % 2 === 0) {
          await mcp.withdrawConnectorTools("scopesentry");
        }
        return true;
      },
      hookRunner,
      mcp,
      classifications,
      { echo: () => true, receive: (frame) => frames.push(frame) },
    );

    await gateway(async (turn) => {
      const sources = {
        action: "scopesentry_inventory_sources",
        kind: request.kind,
        id: request.id,
        revision: request.revision,
        sourceDimension: "project",
        query: "Fiber",
      };
      if (https) {
        https.resolveToLoopback(true);
        assertStringIncludes(await turn(sources), "unavailable");
        https.resolveToLoopback(false);
        await secretStore.deleteSecret("scopesentry-fixture");
        assertStringIncludes(await turn(sources), "unavailable");
        await secretStore.setSecret(
          "scopesentry-fixture",
          fixtureInventoryCredential,
        );
        assertEquals(https.operations.length, operationsBeforeImport);
        assertEquals(await calls(), []);
      }
      deny = "pre";
      assertStringIncludes(await turn(sources), "unavailable");
      assertEquals(await calls(), []);
      deny = "response";
      assertStringIncludes(await turn(sources), "unavailable");
      assertEquals((await calls()).length, 1, "project response denial");
      deny = "";
      const projects = JSON.parse(await turn(sources));
      assertEquals((await calls()).length, 2, "authorized project query");
      assertEquals(projects.sources, [{
        id: request.sourceSelection,
        name: "Fiber",
      }]);
      const tasks = JSON.parse(
        await turn({
          ...sources,
          sourceDimension: "task",
        }),
      );
      assertEquals(tasks.sources, [{
        id: "Fiber verification",
        name: "Fiber verification",
      }]);
      assertEquals(
        await calls(),
        Array(3).fill({
          pageIndex: 1,
          pageSize: 50,
          search: "Fiber",
        }),
      );
      assertStringIncludes(
        await turn({ ...sources, revision: state.revision + 1 }),
        "unavailable",
      );
      assertEquals((await calls()).length, 3);
      deny = "output";
      frames.length = 0;
      assertEquals(JSON.parse(await turn(sources)), projects);
      assert(
        !frames.some(({ type }) => type === "response" || type === "token"),
      );
      assertEquals((await calls()).length, 4);
      deny = "";
      await Deno.writeTextFile(callsPath, "");
      mcpInvocations = 0;
      classificationsSeen = 0;
      assert(
        (await turn({ ...request, sourceSelection: "*" })).includes(
          "unavailable",
        ),
      );
      deny = "pre";
      assert((await turn(request)).includes("unavailable"));
      assertEquals(await calls(), []);
      deny = "response";
      assert((await turn(request)).includes("unavailable"));
      assertEquals((await calls()).length, 1);
      assertEquals(await Deno.readTextFile(path), initial);
      deny = "";
      const result = JSON.parse(await turn(request));
      assertEquals(result.imported, 4);
      assertEquals(result.receipt.status, "succeeded");
      assert(readSentinelAssessment(path)!.revision > state.revision);
      const saved = await Deno.readTextFile(path);
      for (
        const expected of [
          "public.safe.example",
          "api.safe.example",
          "Fiber client",
          "Reviewed second client",
          "Curated optics administration",
          "ScopeSentry project",
        ]
      ) {
        assert(saved.includes(expected), expected);
      }
      assert(!saved.includes("unrelated.example"));
      assert(!saved.includes("synthetic-inventory-fixture"));
      assert(!saved.includes("Do not import this private connector field"));
      assert(!saved.includes("fixture-sensitive-value"));
      assert(!saved.includes("Outside client"));
      const assetMetadata = JSON.parse(saved).nodes.map(
        ({ properties }: { properties?: Record<string, string[]> }) =>
          properties,
      );
      assert(assetMetadata.some(
        (properties: Record<string, string[]> | undefined) =>
          properties?.recordType?.[0] === "A",
      ));
      assert(assetMetadata.some(
        (properties: Record<string, string[]> | undefined) =>
          properties?.appName?.[0] === "Fiber client" &&
          properties.appDescription?.[0] === "Curated optics administration" &&
          properties.category?.[0] === "operator application" &&
          properties.appRegistrationId?.[0] === "fixture-registration",
      ));
      const inventory = {
        action: "inventory",
        kind: "sentinel",
        id: caseId,
        revision: readSentinelAssessment(path)!.revision,
        scope: "membership",
      };
      for (const dsl of ["optics", 'app_description="OPTICS"']) {
        const response = JSON.parse(
          await turn({
            ...inventory,
            assetQuery: { dsl },
          }),
        );
        assertEquals(
          response.page.assets.map(({ label }: { label: string }) => label),
          ["Fiber client"],
        );
      }
      assertEquals(
        JSON.parse(
          await turn({
            ...inventory,
            revision: state.revision,
            assetQuery: { dsl: "optics" },
          }),
        ).page.assets,
        [],
      );
      assertStringIncludes(
        await turn({
          ...inventory,
          id: "not-the-approved-case",
          assetQuery: { dsl: "optics" },
        }),
        "unavailable",
      );
      deny = "inventory";
      const blocked = await turn({
        ...inventory,
        assetQuery: { dsl: "optics" },
      });
      assert(!blocked.includes("Curated optics administration"));
      assertStringIncludes(blocked, "policy");
      deny = "";
      assertEquals((await calls()).length, 4);
      assertEquals(mcpInvocations, 4);
      assertEquals(classificationsSeen, 4);
      assertEquals((await calls()).at(-1).filter, {
        project: [request.sourceSelection],
      });
      deny = "output";
      frames.length = 0;
      assertEquals(JSON.parse(await turn(request)).receipt, result.receipt);
      assert(
        !frames.some(({ type }) => type === "response" || type === "token"),
      );
      assertEquals((await calls()).length, 4);
    });
    deny = "";
    await gateway(async (turn) => {
      assertEquals(
        JSON.parse(await turn(request)).receipt.status,
        "succeeded",
      );
      assertEquals((await calls()).length, 4);
      let latest = readSentinelAssessment(path)!;
      assert(
        (await turn({ ...request, requestId: crypto.randomUUID() })).includes(
          "unavailable",
        ),
      );
      assertEquals((await calls()).length, 4);
      const paged = {
        ...request,
        revision: latest.revision,
        sourceSelection: "abcdef0123456789abcdef01",
        pageCount: 3,
        requestId: crypto.randomUUID(),
      };
      const beforeMulti = await Deno.readTextFile(path);
      for (
        const changes of [
          { pageCount: 11 },
          { page: 999 },
          { pageCount: null },
        ]
      ) {
        assertStringIncludes(
          await turn({ ...paged, ...changes }),
          "unavailable",
        );
      }
      assertEquals((await calls()).length, 4);
      deny = "second-page";
      assertStringIncludes(await turn(paged), "unavailable");
      assertEquals((await calls()).length, 6);
      assertEquals(await Deno.readTextFile(path), beforeMulti);
      deny = "";
      const firstMulti = JSON.parse(await turn(paged));
      assertEquals(firstMulti.receipt.status, "succeeded");
      assertEquals(firstMulti.receipt.pageCount, 3);
      assertEquals(firstMulti.imported, 2);
      const multiSnapshot = await Deno.readTextFile(path);
      assertStringIncludes(multiSnapshot, "first.safe.example");
      assertStringIncludes(multiSnapshot, "second.safe.example");
      assertStringIncludes(multiSnapshot, "subdomain page 2 record 1");
      assert(!multiSnapshot.includes("unrelated.example"));
      const approvedCalls = await calls();
      assertEquals(
        approvedCalls.slice(6).map(
          (
            { asset_type, pageIndex }: {
              asset_type: string;
              pageIndex: number;
            },
          ) => [asset_type, pageIndex],
        ),
        [
          ["subdomain", 1],
          ["subdomain", 2],
          ["app", 1],
          ["asset", 1],
        ],
      );
      assert(
        approvedCalls.slice(6).every(({ filter }: {
          filter: { project: string[] };
        }) => filter.project[0] === paged.sourceSelection),
      );
      assertEquals(JSON.parse(await turn(paged)).receipt, firstMulti.receipt);
      assertStringIncludes(
        await turn({ ...paged, pageCount: 1 }),
        "unavailable",
      );
      assertStringIncludes(
        await turn({ ...paged, pageCount: 2 }),
        "unavailable",
      );
      assertEquals(await calls(), approvedCalls);
      latest = readSentinelAssessment(path)!;
      const completed = {
        ...request,
        revision: latest.revision,
        sourceDimension: "completed_task",
        sourceProjectId: request.sourceSelection,
        sourceSelection: fixtureCompletedTaskId,
        requestId: crypto.randomUUID(),
      };
      const beforeCompleted = await Deno.readTextFile(path);
      for (
        const change of [
          { sourceProjectId: undefined },
          { sourceProjectId: "abcdef0123456789abcdef01" },
          { sourceSelection: fixtureRunningTaskId },
          { sourceSelection: fixtureRerunTaskId },
          { sourceSelection: fixtureSameNameTaskId },
        ]
      ) {
        assertStringIncludes(
          await turn({ ...completed, ...change }),
          "unavailable",
        );
        assertEquals(await Deno.readTextFile(path), beforeCompleted);
      }
      const savedTasks = JSON.parse(
        await turn({
          action: "scopesentry_inventory_sources",
          id: completed.id,
          kind: completed.kind,
          revision: latest.revision,
          sourceDimension: "completed_task",
          sourceProjectId: request.sourceSelection,
        }),
      );
      assertEquals(savedTasks.sources, [{
        id: fixtureCompletedTaskId,
        name: "Fiber verification",
      }]);
      const beforeResultReads = (await calls()).length;
      const finished = JSON.parse(await turn(completed));
      assertEquals(finished.receipt.status, "succeeded");
      assertEquals(finished.receipt.sourceProjectId, completed.sourceProjectId);
      assertEquals(finished.receipt.sourceId, fixtureCompletedTaskId);
      assertEquals(finished.receipt.classification, "INTERNAL");
      assert(/^[a-f0-9]{64}$/.test(finished.receipt.completionDigest));
      assertEquals(finished.imported, 2);
      assertEquals(finished.receipt.sourceRecords, 2);
      assertEquals(finished.receipt.newEvidenceRecords, 2);
      assert(/^[a-f0-9]{64}$/.test(finished.receipt.sourcePagesDigest));
      const published = await Deno.readTextFile(path);
      assertStringIncludes(
        published,
        "completion " + finished.receipt.completionDigest,
      );
      assertStringIncludes(
        published,
        "reported medium · title sha256",
      );
      for (
        const privateText of [
          "private retained request",
          "private retained response",
          "Excluded report",
          "Missing session expiry",
          "excluded task metadata",
          "untrusted website title",
          "untrusted service text",
          "untrusted product text",
        ]
      ) assert(!published.includes(privateText));
      const afterCompletedCalls = await calls();
      assertEquals(afterCompletedCalls.slice(beforeResultReads), [
        { id: fixtureCompletedTaskId },
        ...["subdomain", "asset", "vulnerability"].map((asset_type) => ({
          asset_type,
          filter: {
            project: [request.sourceSelection],
            task: ["Fiber verification"],
          },
          pageIndex: 1,
          pageSize: 100,
        })),
        { id: fixtureCompletedTaskId },
      ]);
      assertEquals(JSON.parse(await turn(completed)).receipt, finished.receipt);
      assertStringIncludes(
        await turn({ ...completed, sourceSelection: fixtureSameNameTaskId }),
        "unavailable",
      );
      assertEquals(
        await calls(),
        https
          ? [...afterCompletedCalls, { id: fixtureCompletedTaskId }]
          : afterCompletedCalls,
      );
      if (https) {
        await secretStore.deleteSecret("scopesentry-fixture");
        assertStringIncludes(await turn(completed), "unavailable");
        await secretStore.setSecret(
          "scopesentry-fixture",
          fixtureInventoryCredential,
        );
        // Simulate process loss after publication but before journal settlement.
        const receipts = new DatabaseSync(
          join(baseDir, "data", "sentinel-inventory-scopesentry-receipts.db"),
        );
        try {
          receipts.prepare(
            "UPDATE inventory_scopesentry_imports SET status = 'pending', token = ? WHERE requestId = ?",
          ).run(
            crypto.randomUUID(),
            completed.requestId,
          );
        } finally {
          receipts.close();
        }
        const previousConnection = mcp.getConnectorTools("scopesentry");
        mcp.manager.reconnectServer("scopesentry", secretStore);
        const deadline = Date.now() + 5000;
        while (
          !mcp.getConnectorTools("scopesentry")?.tools.includes(connectorTool)
        ) {
          assert(
            Date.now() < deadline,
            "Retained HTTPS endpoint did not reconnect",
          );
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        const restored = mcp.getConnectorTools("scopesentry");
        assert(restored?.connectionId !== previousConnection?.connectionId);
        assertEquals(
          restored?.inventorySourceDigest,
          previousConnection?.inventorySourceDigest,
        );
        await secretStore.deleteSecret("scopesentry-fixture");
        assertStringIncludes(await turn(completed), "unavailable");
        await secretStore.setSecret(
          "scopesentry-fixture",
          fixtureInventoryCredential,
        );
        const recovered = JSON.parse(await turn(completed)).receipt;
        assertEquals(recovered.status, "succeeded");
        assertEquals(recovered.nextDigest, finished.receipt.nextDigest);
        assertEquals(
          recovered.completionDigest,
          finished.receipt.completionDigest,
        );
        assertEquals((await calls()).at(-1), { id: fixtureCompletedTaskId });
      }
      latest = readSentinelAssessment(path)!;
      const duplicate = JSON.parse(
        await turn({
          ...completed,
          revision: latest.revision,
          requestId: crypto.randomUUID(),
        }),
      );
      assertEquals(duplicate.receipt.sourceRecords, 2);
      assertEquals(duplicate.receipt.newEvidenceRecords, 0);
      const empty = JSON.parse(
        await turn({
          ...completed,
          page: 2,
          revision: latest.revision,
          requestId: crypto.randomUUID(),
        }),
      );
      assertEquals(empty.receipt.sourceRecords, 0);
      assertEquals(empty.receipt.newEvidenceRecords, 0);
      const withAnotherAsset = JSON.parse(await Deno.readTextFile(path));
      withAnotherAsset.nodes.push({
        kind: "asset",
        assetType: "subdomain",
        id: "another.safe.example",
        label: "another.safe.example",
        properties: { domain: ["another.safe.example"] },
      });
      await Deno.writeTextFile(path, JSON.stringify(withAnotherAsset));
      refreshSentinelAssessment(path);
      assertEquals(
        JSON.parse(await turn(completed)).receipt.status,
        "succeeded",
      );
      const replayedCallCount = (await calls()).length;
      latest = readSentinelAssessment(path)!;
      const saved = await Deno.readTextFile(path);
      revoke = true;
      confirmations = 0;
      assert((await turn({
        ...request,
        revision: latest.revision,
        sourceDimension: "task",
        sourceSelection: "Fiber verification",
        requestId: crypto.randomUUID(),
      })).includes("unavailable"));
      assertEquals((await calls()).length, replayedCallCount + 3);
      assertEquals((await calls()).at(-1).filter, {
        task: ["Fiber verification"],
      });
      assertEquals(await Deno.readTextFile(path), saved);
      assert((await turn(request)).includes("unavailable"));
      assertStringIncludes(
        await turn({
          action: "scopesentry_inventory_sources",
          kind: "sentinel",
          id: caseId,
          revision: latest.revision,
          sourceDimension: "project",
        }),
        "unavailable",
      );
      assertEquals((await calls()).length, replayedCallCount + 3);
    });
  } finally {
    try {
      await mcp.manager.disconnectAll();
    } finally {
      await https?.close();
      await Deno.remove(baseDir, { recursive: true });
    }
  }
}

for (const transport of ["stdio", "native HTTPS"] as const) {
  Deno.test(
    `gateway imports exact retained connector inventory over ${transport} with live policy, scope and idempotent receipt`,
    () => verifyInventoryImport(transport),
  );
}
