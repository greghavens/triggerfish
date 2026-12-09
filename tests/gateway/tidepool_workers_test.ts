import { assert, assertEquals, assertRejects } from "@std/assert";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import { createMessageStore } from "../../src/core/conversation/mod.ts";
import { createMemoryStorage } from "../../src/core/storage/memory.ts";
import { createHookRunner } from "../../src/core/policy/hooks/hooks.ts";
import { createPolicyEngine } from "../../src/core/policy/engine.ts";
import { namedConversations } from "../../src/core/named_records.ts";
import { createOrchestratorFactory } from "../../src/gateway/startup/factory/orchestrator_factory.ts";
import { registerTidepoolChats } from "../../src/gateway/startup/services/tidepool_chats.ts";
import { createA2UIHost } from "../../src/tools/tidepool/host/host.ts";
import { createChatSession } from "../../src/gateway/chat.ts";
import {
  type ChannelId,
  createSession,
  type UserId,
} from "../../src/core/types/session.ts";
import {
  type ChatWorker,
  createChatWorkers,
  type WorkerScope,
} from "../../src/gateway/startup/services/chat_workers.ts";

Deno.test("A branched Tidepool chat steers a live worker, retains its workbook and summarizes the report without owner tools", async () => {
  const root = await Deno.makeTempDir();
  const storage = createMemoryStorage();
  const messages = createMessageStore(storage);
  const registry = createProviderRegistry();
  const parent = crypto.randomUUID();
  const canvasId = crypto.randomUUID();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const foreground = Promise.withResolvers<void>();
  const workerFinished = Promise.withResolvers<void>();
  let runId = "";
  const usage = { inputTokens: 2, outputTokens: 2 };
  const answer = (content: string) => ({ content, usage, toolCalls: [] });
  const call = (name: string, args: Record<string, unknown>) => ({
    content: "",
    usage,
    toolCalls: [{
      type: "function" as const,
      id: crypto.randomUUID(),
      function: { name, arguments: JSON.stringify(args) },
    }],
  });
  registry.register({
    name: "fixture",
    supportsStreaming: false,
    async complete(history, tools, opts) {
      if (opts.requestPurpose === "chat-title") return answer("Worker test");
      const last = String(history.at(-1)?.content);
      if (last === "Keep this note in jail") {
        return call("write_file", { path: "private.txt", content: "Only in memory." });
      }
      if (last.includes("Wrote ") && last.includes("private.txt")) return answer("Private note ready.");
      if (last === "Have another worker verify the fix when it is ready.") {
        foreground.resolve();
        await workerFinished.promise;
        return answer("Foreground reply.");
      }
      if (last === "Delegate the grader") {
        assert(JSON.stringify(tools).includes('"background_agent"'));
        return call("background_agent", {
          action: "start",
          task: "Inspect the workbook.",
        });
      }
      if (last === "Inspect the workbook.") {
        assert(!JSON.stringify(tools).includes('"background_agent"'));
        entered.resolve();
        await release.promise;
        return call("tidepool_output", {
          action: "update",
          id: canvasId,
          html: "stale choice",
        });
      }
      if (
        last.includes("Updated assignment from the parent") &&
        last.includes("only Q2(c)")
      ) {
        return call("read_canvas_output", { id: canvasId });
      }
      if (last.includes('"source":"Q2(c): wrong"')) {
        return call("tidepool_output", {
          action: "update",
          id: canvasId,
          old_text: "wrong",
          new_text: "fixed",
        });
      }
      if (last.startsWith("Updated Canvas output")) {
        return call("write_file", {
          path: "grade-note.txt",
          content: "Only Q2(c) changed.",
        });
      }
      if (last.includes("Wrote ") && last.includes("grade-note.txt")) {
        workerFinished.resolve();
        return answer("Worker fixed Q2(c).");
      }
      if (last === "Restrict the worker") {
        return call("background_agent", {
          action: "steer",
          id: runId,
          note: "Change only Q2(c).",
        });
      }
      if (last === "Try sibling control") {
        return call("background_agent", { action: "cancel", id: runId });
      }
      if (last.includes("Worker unavailable in this chat")) {
        return answer("Isolated.");
      }
      if (last.includes("Steering note queued")) return answer("Redirected.");
      if (last.includes('"status":"running"')) {
        runId = JSON.parse(last).id;
        return answer("Started.");
      }
      if (
        last.startsWith(
          "Continue the existing assignment using the background worker report",
        )
      ) {
        assert(!tools?.length);
        const report = history.findLast(entry => entry.role === "assistant" &&
          String(entry.content).includes('"source":"background_worker"'));
        if (String(report?.content).includes("Owner worker finished.")) return answer("Owner received completion.");
        assert(String(report?.content).includes("Worker fixed Q2(c)."));
        return answer("The grader fix is ready.");
      }
      if (last === "Verify the grader fix.") {
        return answer("Verification passed.");
      }
      if (last === "Workbook verification finished.") {
        return answer("Owner received completion.");
      }
      if (last === "Delegate from owner chat") {
        return call("background_agent", {
          action: "start",
          task: "Report back to owner.",
        });
      }
      if (last === "Report back to owner.") {
        return answer("Owner worker finished.");
      }
      return answer("Unexpected input: " + last.slice(0, 256));
    },
  });
  registry.setDefault("fixture");
  const key = crypto.randomUUID();
  const hookRunner = createHookRunner(createPolicyEngine());
  const owner = createChatSession({
    session: createSession({
      userId: "owner" as UserId,
      channelId: "tidepool" as ChannelId,
    }),
    messageStore: messages,
    providerRegistry: registry,
    getExtraTools: () => [{
      name: "workbook_verify",
      description: "Verify the workbook.",
      parameters: {},
    }],
    toolExecutor(name) {
      assertEquals(name, "workbook_verify");
      return Promise.resolve("Workbook verification finished.");
    },
    hookRunner,
  });
  const host = createA2UIHost({ sessionKey: key, storage, chatSession: owner });
  const factory = createOrchestratorFactory(
    {
      models: {
        primary: { provider: "openai", model: "fixture" },
        providers: { openai: { apiKey: "fixture" } },
      },
      channels: {},
      classification: { mode: "personal" },
    },
    root,
    undefined,
    storage,
  );
  registerTidepoolChats({
    host,
    storage,
    registry,
    factory,
    messages,
    hookRunner,
    ownerChat: owner,
    baseDir: root,
    mainModel: () => "default",
  });
  namedConversations(root).apply(crypto.randomUUID(), [{
    id: parent,
    expectedVersion: 0,
    name: "Parent",
  }]);
  const output = {
    id: canvasId,
    type: "canvas_render_html",
    label: "Workbook",
    html: "Q2(c): wrong",
  };
  const initial = JSON.stringify({
    active: [{ message: output, taint: "INTERNAL", createdAt: 1 }],
    history: [],
  });
  await storage.set("tidepool:canvas:" + parent, initial);
  const saved = await messages.append({
    session_id: "named-conversation-" + parent,
    role: "user",
    classification: "INTERNAL",
    content: "My workbook",
  });
  await host.start(0);
  const ws = new WebSocket(`ws://127.0.0.1:${host.port}/?key=${key}`);
  const waits: Array<(e: Record<string, any>) => void> = [];
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    for (const cb of [...waits]) cb(msg);
  };
  function receive(predicate: (e: Record<string, any>) => boolean) {
    return new Promise<Record<string, any>>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(Error("Timed out waiting for " + predicate)),
        8000,
      );
      const listener = (e: Record<string, any>) => {
        if (!predicate(e)) return;
        clearTimeout(timeout);
        waits.splice(waits.indexOf(listener), 1);
        resolve(e);
      };
      waits.push(listener);
    });
  }
  function request(chatId: string, action: string, fields: object = {}, replyType?: string) {
    const done = receive((e) =>
      action === "branch" ? e.type === "created" : e.chatId === chatId &&
        e.type === (replyType ?? (action === "open" ? "opened" : "finished"))
    );
    ws.send(JSON.stringify({ topic: "chats", chatId, action, ...fields }));
    return done;
  }
  try {
    await new Promise<void>((resolve) => ws.onopen = () => resolve());
    await request(parent, "open");
    const branch =
      (await request(parent, "branch", { messageId: saved.message_id })).record
        .id;
    await request(branch, "open");
    const launched = await request(branch, "message", {
      content: "Delegate the grader",
    });
    assertEquals(launched.messages.at(-1).text, "Started.");
    await entered.promise;
    const sessionId = "named-conversation-" + branch;
    const anchor = (await messages.loadSession(sessionId)).find((row) =>
      row.content === "Delegate the grader"
    )!;
    await messages.markCompacted(sessionId, anchor.sequence, anchor.sequence);
    assert(
      !(await messages.loadActive(sessionId)).some((row) =>
        row.message_id === anchor.message_id
      ),
    );
    assertEquals(
      (await request(parent, "message", { content: "Try sibling control" }))
        .messages.at(-1).text,
      "Isolated.",
    );
    assertEquals(
      (await request(branch, "message", { content: "Restrict the worker" }))
        .messages.at(-1).text,
      "Redirected.",
    );
    const busy = request(branch, "message", {
      content: "Have another worker verify the fix when it is ready.",
    });
    await foreground.promise;
    const completed = receive((e) =>
      e.chatId === branch && e.type === "finished" &&
      e.messages?.at(-1)?.text === "The grader fix is ready."
    );
    release.resolve();
    assertEquals((await busy).messages.at(-1).text, "Foreground reply.");
    const end = await completed;
    assertEquals(end.messages.at(-1).text, "The grader fix is ready.");
    assert(runId);
    const jobs = await storage.list("tidepool:worker:" + branch + ":");
    assertEquals(jobs.length, 1);
    const job: ChatWorker = JSON.parse(
      (await storage.get("tidepool:worker:" + branch + ":" + runId))!,
    );
    assertEquals(job.changes, [
      "Updated Canvas output " + canvasId,
      "Wrote grade-note.txt",
    ]);
    const results = await messages.loadSession("named-conversation-" + branch);
    assertEquals(
      results.flatMap((row) => row.workerResultId ? [row.workerResultId] : []),
      [runId],
    );
    assertEquals(
      JSON.parse((await storage.get("tidepool:canvas:" + branch))!).active[0]
        .message.html,
      "Q2(c): fixed",
    );
    assertEquals(await storage.get("tidepool:canvas:" + parent), initial);
    assertEquals(
      await Deno.readTextFile(
        root + "/workspaces/owner-chat-" + branch + "/internal/grade-note.txt",
      ),
      "Only Q2(c) changed.",
    );
    const afterWorker = (await request(branch, "branch", { messageId: end.messages.at(-1).messageId })).record.id;
    assertEquals(await Deno.readTextFile(root + "/workspaces/owner-chat-" + afterWorker + "/internal/grade-note.txt"),
      "Only Q2(c) changed.");
    assertEquals(
      await Deno.stat(
        root + "/workspaces/owner-chat-" + parent + "/internal/grade-note.txt",
      ).then(() => true, () => false),
      false,
    );
    const ownerResponse = receive((e) =>
      e.type === "chat_history" &&
      e.entries?.at(-1)?.text === "Owner received completion."
    );
    ws.send(
      JSON.stringify({ type: "message", content: "Delegate from owner chat" }),
    );
    await ownerResponse;
    assertEquals(
      (await messages.loadSession(owner.ownerContextId!())).filter((row) =>
        row.workerResultId
      ).length,
      1,
    );
    // Branching a jailed transcript and exporting an entry never stage
    // user content in the gateway's durable store or workspace.
    const enabled = await request(parent, "jail", {}, "notice");
    assertEquals(enabled.jailed, true);
    assertEquals(enabled.canvas, []);
    const jailedTurn = await request(parent, "message", { content: "Keep this note in jail" });
    const boundary = jailedTurn.messages.at(-1);
    assertEquals(boundary.text, "Private note ready.");
    const observer = new WebSocket(`ws://127.0.0.1:${host.port}/?key=${key}`);
    const observed: string[] = [];
    let child: string;
    try {
      await new Promise<void>(resolve => observer.onopen = () => resolve());
      observer.onmessage = event => observed.push(event.data);
      async function observerList() {
        const reply = Promise.withResolvers<void>();
        function receiveList(event: MessageEvent) {
          if (JSON.parse(event.data).type === "list") reply.resolve();
        }
        observer.addEventListener("message", receiveList);
        observer.send(JSON.stringify({topic: "chats", action: "list"}));
        try { await reply.promise; }
        finally { observer.removeEventListener("message", receiveList); }
      }
      await observerList();
      const created = (await request(parent, "branch", { messageId: boundary.messageId })).record;
      assertEquals(created.name, "Jailed chat");
      assertEquals(created.parentChatId, parent);
      child = created.id;
      await observerList();
      const received = observed.join("\n");
      assert(!received.includes(parent));
      assert(!received.includes(child));
      assert(!received.includes("Private note ready."));
    } finally {
      observer.close();
    }
    assertEquals((await request(child, "open")).jailed, true);
    assertEquals(await messages.loadSession("named-conversation-" + child), []);
    assertEquals(await storage.get("tidepool:branch:" + child), null);
    const path = "internal/private.txt";
    const exported = await request(child, "jail_export", { path }, "jail_exported");
    assertEquals(atob(exported.data), "Only in memory.");
    assertEquals((await request(child, "jail_release", { path, version: "stale" }, "jail_entries")).entries.length, 1);
    assertEquals((await request(child, "jail_release", { path, version: exported.version }, "jail_entries")).entries, []);
    const forged = root + "/forged-jail-save.txt";
    await request(parent, "jail_save", { path, diskPath: forged }, "error");
    assertEquals(await Deno.stat(forged).then(() => true, () => false), false);
    assertEquals((await request(parent, "jail_list", {}, "jail_entries")).entries.length, 1);
    const disabled = await request(parent, "jail", {}, "notice");
    assertEquals(disabled.jailed, false);
    assertEquals(disabled.canvas, [output]);
  } finally {
    release.resolve();
    workerFinished.resolve();
    ws.close();
    await host.stop();
    await storage.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("Changing jail policy drains a private worker without waiting for its parent turn lock", async () => {
  const durable = createMemoryStorage();
  const ram = createMemoryStorage();
  const entered = Promise.withResolvers<void>();
  const parentLock = Promise.withResolvers<void>();
  const scope: WorkerScope = {
    chatId: crypto.randomUUID(), contextId: crypto.randomUUID(),
    anchor: crypto.randomUUID(), classification: "INTERNAL", jailed: true,
  };
  const workers = createChatWorkers(durable, async (_job, signal, _boundary, recordChange) => {
    await recordChange("Edited private notes");
    entered.resolve();
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    return "Private reply";
  }, () => parentLock.promise, () => ram);
  try {
    const { id } = JSON.parse(await workers.control(scope, { action: "start", task: "Private assignment" }, () => true));
    await entered.promise;
    await workers.stopContext(scope.contextId);
    assertEquals(await durable.list("tidepool:worker:"), []);
    const jobs = await ram.list("tidepool:worker:");
    assertEquals(jobs.length, 1);
    assertEquals(JSON.parse((await ram.get(jobs[0]))!).status, "cancelled");
    const outside = await workers.control({ ...scope, jailed: undefined }, { action: "result", id }, () => true);
    assert(outside.includes("unavailable"));
  } finally {
    parentLock.resolve();
  }
});

Deno.test("Chat worker cancellation stops the child and recovery delivers an interrupted assignment", async () => {
  const storage = createMemoryStorage();
  const scope: WorkerScope = {
    chatId: crypto.randomUUID(),
    contextId: crypto.randomUUID(),
    anchor: crypto.randomUUID(),
    classification: "CONFIDENTIAL",
  };
  const delivered = Promise.withResolvers<ChatWorker>();
  const afterWrite = Promise.withResolvers<void>();
  const workers = createChatWorkers(
    storage,
    async (_job, signal, _boundary, recordChange) => {
      await recordChange("Edited notes.txt");
      afterWrite.resolve();
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true })
      );
      return "Late result";
    },
    (job) => {
      delivered.resolve(job);
      return Promise.resolve();
    },
  );
  const { id } = JSON.parse(
    await workers.control(scope, { action: "start", task: "Wait" }, () => true),
  );
  await afterWrite.promise;
  await workers.control(scope, { action: "cancel", id }, () => true);
  assertEquals((await delivered.promise).status, "cancelled");
  assertEquals(
    JSON.parse(
      await workers.control(scope, { action: "result", id }, () => true),
    ).result,
    "The assignment was cancelled.\nChanges already applied:\n- Edited notes.txt",
  );
  const orphan = {
    ...scope,
    id: crypto.randomUUID(),
    task: "Interrupted",
    status: "running",
  };
  await storage.set(
    "tidepool:worker:" + scope.contextId + ":" + orphan.id,
    JSON.stringify(orphan),
  );
  const recovered = Promise.withResolvers<ChatWorker>();
  createChatWorkers(storage, () => {
    throw Error("Side effects must never be replayed.");
  }, (job) => {
    recovered.resolve(job);
    return Promise.resolve();
  });
  assertEquals((await recovered.promise).status, "failed");
});

Deno.test("Damaged records are isolated and a final report identifies steering that arrived after the last decision", async () => {
  const storage = createMemoryStorage();
  const scope: WorkerScope = {
    chatId: crypto.randomUUID(),
    contextId: crypto.randomUUID(),
    anchor: crypto.randomUUID(),
    classification: "PUBLIC",
  };
  const prefix = "tidepool:worker:" + scope.contextId + ":";
  await storage.set(prefix + crypto.randomUUID(), "{");
  await storage.set(prefix + crypto.randomUUID(), "null");
  const lastDecision = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<ChatWorker>();
  const worker = createChatWorkers(storage, async (_job, _signal, boundary) => {
    await boundary("before_action");
    lastDecision.resolve();
    await finish.promise;
    return "Finished original assignment.";
  }, (job) => {
    delivered.resolve(job);
    return Promise.resolve();
  });
  const { id } = JSON.parse(
    await worker.control(
      scope,
      { action: "start", task: "Check the file" },
      () => true,
    ),
  );
  await lastDecision.promise;
  assertEquals(
    JSON.parse(await worker.control(scope, { action: "status" }, () => true))
      .length,
    1,
  );
  assert(
    (await worker.control(scope, {
      action: "steer",
      id,
      note: "Also check the footer.",
    }, () => true)).includes("queued"),
  );
  finish.resolve();
  const report = await delivered.promise;
  assertEquals(report.status, "completed");
  assert(
    report.result?.includes(
      "Unapplied steering notes (1):\n- Also check the footer.",
    ),
  );
});

Deno.test("a policy transition times out until an unresponsive chat worker finishes", async () => {
  const release = Promise.withResolvers<string>();
  const scope: WorkerScope = {
    chatId: crypto.randomUUID(), contextId: crypto.randomUUID(),
    anchor: crypto.randomUUID(), classification: "INTERNAL", jailed: true,
  };
  const workers = createChatWorkers(createMemoryStorage(), () => release.promise,
    () => Promise.resolve(), () => createMemoryStorage());
  try {
    await workers.control(scope, { action: "start", task: "Wait" }, () => true);
    await assertRejects(() => workers.drainContext(scope.contextId, 10), Error, "still stopping");
  } finally {
    release.resolve("done");
    await workers.drainContext(scope.contextId);
  }
});

Deno.test("A transient delivery failure retries without rerunning the worker", async () => {
  const store = createMemoryStorage();
  let executions = 0, deliveries = 0;
  const accepted = Promise.withResolvers<void>();
  const workers = createChatWorkers(store, async () => { executions++; return "Ready."; }, () => {
    if (++deliveries === 1) return Promise.reject(Error("Temporary delivery error"));
    accepted.resolve();
    return Promise.resolve();
  });
  const scope = { chatId: crypto.randomUUID(), contextId: crypto.randomUUID(), anchor: crypto.randomUUID(),
    classification: "PUBLIC" as const };
  await workers.control(scope, { action: "start", task: "Summarize" }, () => true);
  await accepted.promise;
  assertEquals(executions, 1);
  assertEquals(deliveries, 2);
});
