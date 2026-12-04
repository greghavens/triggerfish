import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import type { TriggerFishConfig } from "../../src/core/config.ts";
import { createToolFloorRegistry } from "../../src/core/security/tool_floors.ts";
import { createSqliteStorage } from "../../src/core/storage/sqlite.ts";
import { buildSchedulerInfrastructure } from "../../src/gateway/startup/infra/core_infra.ts";
import { initializeSessionInfrastructure } from "../../src/gateway/startup/infra/storage.ts";
import { createPersistentCronManager } from "../../src/scheduler/cron/cron.ts";
import { openSchedulerCronAdmissions } from "../../src/scheduler/cron/admissions.ts";
import { tickCronJobs } from "../../src/scheduler/service_cron.ts";
import { schedulerExecutionIdentity } from "../../src/scheduler/service_execution.ts";
import { createTidepoolWorkflowsHandler } from "../../src/tools/tidepool/host/host_workflows.ts";
import type { ActiveRunSnapshot } from "../../src/workflow/registry_types.ts";
import { createWorkflowStore } from "../../src/workflow/store.ts";

Deno.test("Tidepool schedules a named-chat workflow without inference and records isolated runs", async () => {
  const directory = await Deno.makeTempDir();
  const storage = createSqliteStorage(join(directory, "triggerfish.db"));
  const store = createWorkflowStore(storage);
  const ownerRunId = crypto.randomUUID();
  let providerRequests = 0;
  const fixtureModel = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      if (new URL(request.url).pathname !== "/v1/chat/completions") {
        return new Response(null, { status: 404 });
      }
      providerRequests++;
      const body = await request.json();
      const toolResults = body.messages.filter((item: { role: string }) =>
        item.role === "tool"
      );
      const delta = toolResults.length
        ? { role: "assistant", content: "Cron fixture finished." }
        : {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: "control-owner-workflow",
              type: "function",
              function: {
                name: "workflow_control",
                arguments: JSON.stringify({
                  run_id: ownerRunId,
                  action: "stop",
                }),
              },
            },
            {
              index: 1,
              id: "run-workflow",
              type: "function",
              function: {
                name: "workflow_run",
                arguments: JSON.stringify({ name: "Scheduled workflow" }),
              },
            },
          ],
        };
      if (toolResults.length) {
        assertStringIncludes(
          JSON.stringify(toolResults[0]),
          "Workflow run registry not available",
        );
      }
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n` +
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  );
  try {
    const config: TriggerFishConfig = {
      models: {
        primary: { provider: "ollama", model: "fixture" },
        providers: {
          ollama: {
            model: "fixture",
            endpoint: `http://127.0.0.1:${fixtureModel.addr.port}`,
          },
        },
      },
      channels: {},
      classification: { mode: "personal" },
    };
    const cronManager = await createPersistentCronManager(storage);
    const { schedulerConfig, workflowRunRegistry } =
      buildSchedulerInfrastructure(
        config,
        directory,
        {
          cronManager,
          storage,
          ...initializeSessionInfrastructure(storage),
          fsPathMap: new Map(),
          fsDefault: "PUBLIC",
          toolFloorRegistry: createToolFloorRegistry(),
        },
      );
    const yaml = `document:
  dsl: "1.0"
  namespace: fixture
  name: scheduled-fixture
do:
  - scheduled_wait:
      wait: PT0.1S`;
    const providerRegistry = createProviderRegistry();
    providerRegistry.register({
      name: "fixture",
      supportsStreaming: false,
      complete(messages, tools) {
        assertStringIncludes(JSON.stringify(tools), '"name":"workflow_save"');
        const receipt = messages.findLast(({ role }) => role === "tool");
        if (receipt) {
          assertStringIncludes(String(receipt.content), "WORKFLOW_SAVED_OK");
        }
        return Promise.resolve({
          content: receipt ? "Workflow saved." : "",
          toolCalls: receipt ? [] : [{
            id: "create-workflow",
            type: "function",
            function: {
              name: "workflow_save",
              arguments: JSON.stringify({ name: "Scheduled workflow", yaml }),
            },
          }],
          usage: { inputTokens: 1, outputTokens: 1 },
        });
      },
    });
    providerRegistry.setDefault("fixture");
    const id = crypto.randomUUID();
    const { orchestrator, session } = await schedulerConfig.orchestratorFactory
      .create(
        `tidepool:${id}`,
        {
          ownerChat: {
            id,
            taint: "PUBLIC",
            providerRegistry,
            onEvent() {},
            isCurrent: () => true,
          },
        },
      );
    const turn = await orchestrator.executeAgentTurn({
      session,
      targetClassification: "RESTRICTED",
      message: "Create Scheduled workflow.",
    });
    assert(turn.ok);
    assert(await store.loadWorkflowDefinition("Scheduled workflow", "PUBLIC"));

    const ownerRun = workflowRunRegistry.registerRun({
      runId: ownerRunId,
      workflowName: "Owner workflow",
      taint: "PUBLIC",
    });
    const running = Promise.withResolvers<ActiveRunSnapshot | null>();
    const directRunning = Promise.withResolvers<ActiveRunSnapshot | null>();
    let observedRuns = 0;
    const off = workflowRunRegistry.subscribeRichEvents((event) => {
      if (
        event.type === "STEP_STARTED" && event.taskName === "scheduled_wait"
      ) {
        observedRuns++;
        (observedRuns === 1 ? running : directRunning).resolve(
          workflowRunRegistry.getActiveRun(event.runId),
        );
      }
    });
    const job = cronManager.create({
      expression: "* * * * *",
      task: "Run Scheduled workflow.",
      classificationCeiling: "PUBLIC",
    });
    assert(job.ok);
    const signal = AbortSignal.timeout(5_000);
    const timeout = () => running.reject(signal.reason);
    signal.addEventListener("abort", timeout, { once: true });
    try {
      tickCronJobs(schedulerConfig, cronManager);
      const active = await running.promise;
      assert(active);
      assertEquals(active.workflowName, "Scheduled workflow");
      assertEquals(active.currentTaskName, "scheduled_wait");
      assertEquals(active.status, "running");
      while (cronManager.history(job.value.id).length === 0) {
        signal.throwIfAborted();
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assertEquals(cronManager.history(job.value.id)[0].success, true);
      assertEquals(ownerRun.signal.aborted, false);
      assertEquals(workflowRunRegistry.getActiveRun(active.runId), null);
      const result = await store.loadWorkflowRunLog(active.runId, "PUBLIC");
      assertEquals(result?.steps.map(({ status }) => status), [
        "running",
        "completed",
      ]);
      assert(providerRequests > 0);

      // Keep a former free-form cron job and a typed Tidepool schedule distinct.
      assert(cronManager.delete(job.value.id).ok);
      const requestsBeforeSchedule = providerRequests;
      const workflows = createTidepoolWorkflowsHandler(
        store,
        workflowRunRegistry,
        { cronManager },
      );
      const invalid = await workflows.scheduleRun(
        "Scheduled workflow",
        "invalid",
        "PUBLIC",
      );
      assertEquals(invalid.ok, false);
      const once = await workflows.scheduleRun(
        "Scheduled workflow",
        "once:2000-01-01T00:00:00Z",
        "PUBLIC",
      );
      assertEquals(once.ok, false);
      assertStringIncludes(
        String(once.error),
        "Choose a future date and time",
      );
      const scheduled = await workflows.scheduleRun(
        "Scheduled workflow",
        "* * * * *",
        "PUBLIC",
      );
      assertEquals(scheduled.ok, true);
      const reopened = await createPersistentCronManager(storage);
      const persisted = reopened.list()[0];
      assertEquals(persisted.id, scheduled.jobId);
      assertEquals(persisted.workflowName, "Scheduled workflow");
      assertEquals(persisted.classificationCeiling, "PUBLIC");

      const due = new Date();
      signal.addEventListener(
        "abort",
        () => directRunning.reject(signal.reason),
        { once: true },
      );
      tickCronJobs(schedulerConfig, reopened, due);
      tickCronJobs(schedulerConfig, reopened, due);
      const direct = await directRunning.promise;
      assert(direct);
      assertEquals(direct.status, "running");
      assertEquals(direct.currentTaskName, "scheduled_wait");
      while (reopened.history(persisted.id).length === 0) {
        signal.throwIfAborted();
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assertEquals(reopened.history(persisted.id)[0].success, true);
      const directResult = await store.loadWorkflowRunLog(
        direct.runId,
        "PUBLIC",
      );
      assertEquals(directResult?.steps.map(({ status }) => status), [
        "running",
        "completed",
      ]);
      tickCronJobs(schedulerConfig, reopened, due);
      assertEquals(reopened.history(persisted.id).length, 1);
      assertEquals(providerRequests, requestsBeforeSchedule);

      await store.saveWorkflowDefinition("Protected fixture", yaml, "INTERNAL");
      const denied = await workflows.scheduleRun(
        "Protected fixture",
        "* * * * *",
        "PUBLIC",
      );
      assertEquals(denied.ok, false);
      assertEquals(cronManager.list().length, 1);

      await store.saveWorkflowDefinition(
        "Scheduled workflow",
        yaml,
        "INTERNAL",
      );
      const later = new Date(due.getTime() + 60_000);
      tickCronJobs(
        {
          ...schedulerConfig,
          cronAdmissions: openSchedulerCronAdmissions(
            join(directory, "scheduler-cron-admissions.db"),
            { now: () => later.getTime() },
          ),
        },
        reopened,
        later,
      );
      while (reopened.history(persisted.id).length < 2) {
        signal.throwIfAborted();
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assertEquals(reopened.history(persisted.id)[1].success, false);
      assertEquals(observedRuns, 2);
      assertEquals(providerRequests, requestsBeforeSchedule);

      assert(reopened.delete(persisted.id).ok);
      await store.saveWorkflowDefinition("Once fixture", yaml, "PUBLIC");
      const onceHandler = createTidepoolWorkflowsHandler(
        store,
        workflowRunRegistry,
        { cronManager: reopened },
      );
      const runAt = new Date(Date.now() + 300_000);
      const oneTime = await onceHandler.scheduleRun(
        "Once fixture",
        `once:${runAt.toISOString()}`,
        "PUBLIC",
      );
      assert(oneTime.ok);
      const oneTimeManager = await createPersistentCronManager(storage);
      const staleManager = await createPersistentCronManager(storage);
      const oneTimeJob = oneTimeManager.list()[0];
      assertEquals(oneTimeJob.runAt, runAt.getTime());
      let clock = new Date(runAt.getTime() - 1);
      const oneTimeConfig = {
        ...schedulerConfig,
        cronAdmissions: openSchedulerCronAdmissions(
          join(directory, "scheduler-cron-admissions.db"),
          { now: () => clock.getTime() },
        ),
      };
      tickCronJobs(oneTimeConfig, oneTimeManager, clock);
      assertEquals(oneTimeManager.history(oneTimeJob.id), []);
      assertEquals(oneTimeManager.list()[0].enabled, true);

      clock = new Date(runAt.getTime() + 120_000);
      tickCronJobs(oneTimeConfig, oneTimeManager, clock);
      tickCronJobs(oneTimeConfig, staleManager, clock);
      while (oneTimeManager.history(oneTimeJob.id).length === 0) {
        signal.throwIfAborted();
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const afterRestart = await createPersistentCronManager(storage);
      assertEquals(afterRestart.list()[0].enabled, false);
      assertEquals(
        afterRestart.history(oneTimeJob.id).map(({ success }) => success),
        [true],
      );

      const newOccurrence = Math.floor(clock.getTime() / 60_000);
      const cleanup = schedulerExecutionIdentity(
        "cron",
        "cleanup-fixture",
        newOccurrence,
      );
      oneTimeConfig.cronAdmissions.admit({
        id: cleanup.id,
        jobId: cleanup.sourceId,
        occurrence: newOccurrence,
        promptSha256: "0".repeat(64),
        classificationCeiling: "PUBLIC",
      });
      const old = schedulerExecutionIdentity(
        "cron",
        oneTimeJob.id,
        Math.floor(runAt.getTime() / 60_000),
      );
      assertEquals(oneTimeConfig.cronAdmissions.has(old.id), false);
      tickCronJobs(oneTimeConfig, staleManager, clock);
      while (staleManager.list()[0].enabled) {
        signal.throwIfAborted();
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      tickCronJobs(oneTimeConfig, afterRestart, clock);
      assertEquals(observedRuns, 3);
      assertEquals(providerRequests, requestsBeforeSchedule);
      assertEquals(
        (await store.listWorkflowRuns("PUBLIC", {
          workflowName: "Once fixture",
        })).length,
        1,
      );
    } finally {
      signal.removeEventListener("abort", timeout);
      off();
    }
  } finally {
    await fixtureModel.shutdown();
    await storage.close();
    await Deno.remove(directory, { recursive: true });
  }
});
