import { assert, assertEquals, assertNotEquals, assertRejects } from "@std/assert";
import { branchConversation } from "../../src/core/conversation/branch.ts";
import { createMessageStore } from "../../src/core/conversation/mod.ts";
import { createMemoryStorage } from "../../src/core/storage/memory.ts";

Deno.test("a branch preserves the selected prefix, IDs in compaction, and its classification floor", async () => {
  const storage = createMemoryStorage();
  const messages = createMessageStore(storage);
  const first = await messages.append({
    session_id: "source",
    role: "user",
    content: "Earlier",
    classification: "INTERNAL",
  });
  await messages.append({
    session_id: "source",
    role: "compaction_summary",
    content: "Earlier summary",
    classification: "INTERNAL",
    compaction: {
      throughSequence: first.sequence,
      sourceMessageIds: [first.message_id],
    },
  });
  const endpoint = await messages.append({
    session_id: "source",
    role: "assistant",
    content: "Same reply",
    classification: "CONFIDENTIAL",
  });
  await messages.append({
    session_id: "source",
    role: "assistant",
    content: "Same reply",
    classification: "RESTRICTED",
  });
  const source = await messages.loadActive("source");
  await branchConversation(
    storage,
    source,
    endpoint.message_id,
    "branch",
    "branch-floor",
    () => Promise.resolve(),
  );
  const branch = await messages.loadActive("branch");
  assertEquals(branch.map((row) => row.content), [
    "Earlier",
    "Earlier summary",
    "Same reply",
  ]);
  assertEquals(branch[1].compaction?.sourceMessageIds, [branch[0].message_id]);
  assertNotEquals(branch[0].message_id, first.message_id);
  assertEquals(branch[0].timestamp, first.timestamp);
  assertEquals(await storage.get("branch-floor"), "CONFIDENTIAL");
  const next = await messages.append({
    session_id: "branch",
    role: "user",
    content: "Follow-up",
    classification: "CONFIDENTIAL",
  });
  assertEquals(next.sequence, endpoint.sequence + 1);
  await assertRejects(() =>
    branchConversation(
      storage,
      source,
      endpoint.message_id,
      "failed",
      "failed-floor",
      () => Promise.reject(Error("Source changed")),
    )
  );
  assertEquals(await messages.loadSession("failed"), []);
  assertEquals(await storage.get("failed-floor"), null);
  assertEquals(await messages.loadActive("source"), source);
});

Deno.test("editing persisted history checks the head and removes abandoned tool turns and summaries atomically", async () => {
  const { createSqliteStorage } = await import(
    "../../src/core/storage/sqlite.ts"
  );
  const { editChatHistory } = await import("../../src/gateway/chat_history.ts");
  const storage = createSqliteStorage(":memory:");
  try {
    const store = createMessageStore(storage);
    const append = (
      role: "user" | "assistant" | "tool_call" | "compaction_summary",
      content: string,
    ) =>
      store.append({
        role,
        content,
        classification: "INTERNAL",
        session_id: "owner",
      });
    const input = await append("user", "Keep this");
    await append("tool_call", "Discard this");
    const reply = await append("assistant", "Last reply");
    await append("compaction_summary", "Discard this summary");
    await assertRejects(() =>
      editChatHistory(store, "owner", {
        action: "resume",
        messageId: input.message_id,
        headId: input.message_id,
      }, () => true)
    );
    assertEquals((await store.loadActive("owner")).length, 4);
    await editChatHistory(store, "owner", {
      action: "delete_response",
      messageId: reply.message_id,
      headId: reply.message_id,
    }, () => true);
    assertEquals(await store.loadSession("owner"), [input]);
    const next = await append("user", "New direction");
    assertEquals(next.sequence, 4);
    // The preceding user turn can age out of the visible transcript.
    const { convRecordKey } = await import(
      "../../src/core/conversation/mod.ts"
    );
    const old = { ...input, timestamp: "2000-01-01T00:00:00.000Z" };
    await storage.set(
      convRecordKey("owner", input.sequence),
      JSON.stringify(old),
    );
    await store.truncateAfter!("owner", input.sequence);
    const onlyReply = await append("assistant", "First visible reply");
    await editChatHistory(store, "owner", {
      action: "delete_response",
      messageId: onlyReply.message_id,
      headId: onlyReply.message_id,
    }, () => true);
    assertEquals(await store.loadSession("owner"), [old]);
  } finally {
    await storage.close();
  }
});

Deno.test("branch takes historical Canvas bytes from legacy receipts and preserves independent versions", async () => {
  const { branchCanvas } = await import(
    "../../src/gateway/startup/services/branch_canvas.ts"
  );
  const { changeCanvasOutput } = await import(
    "../../src/tools/tidepool/canvas_workspace.ts"
  );
  const store = createMessageStore(createMemoryStorage());
  const append = (
    sequence: number,
    role: "tool_call" | "assistant",
    content: string,
    tool_name?: string,
  ) =>
    store.append({
      role,
      content,
      tool_name,
      classification: "INTERNAL",
      session_id: "source",
    }).then((row) => ({
      ...row,
      timestamp: new Date(1000 + sequence).toISOString(),
    }));
  const rows = [
    await append(
      1,
      "tool_call",
      "Rendered. Output ID book.",
      "tidepool_render_file",
    ),
    await append(
      2,
      "tool_call",
      "Updated Canvas output book",
      "tidepool_output",
    ),
    await append(3, "assistant", "Here is the workbook."),
    await append(
      4,
      "tool_call",
      "Updated Canvas output book",
      "tidepool_output",
    ),
    await append(
      4,
      "tool_call",
      "Rendered. Output ID extra.",
      "tidepool_render_html",
    ),
  ];
  const message = {
    type: "canvas_render_file" as const,
    id: "book",
    label: "Workbook",
    mime: "application/pdf",
    filename: "book.pdf",
  };
  const source = JSON.stringify({
    history: ["MQ==", "Mg=="].map((data) => ({
      message: { ...message, data },
      taint: "INTERNAL",
    })),
    active: [{ message: { ...message, data: "Mw==" }, taint: "RESTRICTED" }, {
      message: {
        type: "canvas_render_html",
        id: "extra",
        label: "Later",
        html: "later",
      },
    }],
  });
  const branch = branchCanvas(source, rows, rows[2]);
  assertEquals(branch.active.map((item) => item.message), [{
    ...message,
    data: "Mg==",
  }]);
  assertEquals(branch.history.map((item) => item.message), [{
    ...message,
    data: "MQ==",
  }]);
  changeCanvasOutput(
    branch,
    { action: "restore", id: "book", version: 1 },
    "INTERNAL",
  );
  assertEquals(branch.active[0].message, { ...message, data: "MQ==" });
  assertEquals(JSON.parse(source).active[0].message.data, "Mw==");
});

Deno.test("an edit-only workspace receipt can carry the unchanged file at the branch point", async () => {
  const { branchFiles } = await import(
    "../../src/gateway/startup/services/branch_files.ts"
  );
  const root = await Deno.makeTempDir();
  const store = createMessageStore(createMemoryStorage());
  try {
    await Deno.mkdir(root + "/internal");
    await Deno.writeTextFile(root + "/internal/grader.ts", "saved grader");
    await store.append({
      session_id: "source",
      role: "tool_call",
      tool_name: "edit_file",
      content: "Edited grader.ts (12 bytes written)",
      classification: "INTERNAL",
    });
    const boundary = await store.append({
      session_id: "source",
      role: "assistant",
      content: "Done",
      classification: "INTERNAL",
    });
    const rows = await store.loadActive("source");
    const files = await branchFiles(rows, boundary, root);
    assertEquals(files.contents.get("internal/grader.ts"), "saved grader");
    assertEquals(files.floor, "INTERNAL");
    await Deno.rename(root + "/internal/grader.ts", root + "/other.ts");
    await Deno.symlink(root + "/other.ts", root + "/internal/grader.ts");
    await assertRejects(
      () => branchFiles(rows, boundary, root),
      Error,
      "unavailable at this message",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("a branch verifies the exact RAM revision of an edited command-created file", async () => {
  const { createMemoryJail, scopedMemoryJail } = await import("../../src/exec/memory_jail.ts");
  const { createJailFilesystemSandbox } = await import("../../src/exec/sandbox/jail_filesystem.ts");
  const { branchFiles } = await import("../../src/gateway/startup/services/branch_files.ts");
  const root = Deno.cwd();
  const source = createMemoryJail();
  const jail = scopedMemoryJail(source, "internal");
  assert(jail.commit({
    ...jail.snapshot(), files: [{ path: "sample", data: new TextEncoder().encode("initial"), mode: 0o600 }],
  }).ok);
  const sandbox = createJailFilesystemSandbox(jail, undefined, () => root + "/internal");
  const args = { path: "sample", old_text: "initial", new_text: "edited" };
  const receipt = await sandbox.request({ op: "edit", id: "edit", args });
  assert(receipt.ok && receipt.result);
  const store = createMessageStore(createMemoryStorage());
  const edit = await store.append({
    session_id: "source", role: "tool_call", tool_name: "edit_file", tool_args: args,
    content: receipt.result, classification: "INTERNAL",
  });
  // Use the same clock tick for the receipt and replacement: only the version
  // in the source message can distinguish the two.
  const boundary = { ...edit, timestamp: new Date(0).toISOString() };
  const files = await branchFiles([edit], boundary, root, source);
  assertEquals(files.contents.get("internal/sample"), "edited");
  assertEquals(files.floor, "INTERNAL");
  assert(jail.write("sample", "later").ok);
  await assertRejects(() => branchFiles([edit], boundary, root, source), Error, "unavailable at this message");
});

Deno.test("a named Canvas can reload and publish another output before an earlier display ACK", async () => {
  const { namedChatCanvas } = await import("../../src/gateway/startup/services/tidepool_chat_canvas.ts");
  const published = Promise.withResolvers<void>();
  const ack = Promise.withResolvers<boolean>();
  const ids: string[] = [];
  const canvas = namedChatCanvas(createMemoryStorage(), crypto.randomUUID(), (event) => {
    if ("id" in event) ids.push(event.id);
    published.resolve();
  }, () => ids.length ? Promise.resolve(false) : ack.promise);
  const render = (name: string) => canvas.execute("tidepool_render_file", {
    label: name, filename: name, mime: "text/plain", data: "YQ==",
  }, () => true);
  const first = render("first.txt");
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  try {
    await published.promise;
    // Release after a deadline so a regression fails cleanly and frees the lock.
    watchdog = setTimeout(() => ack.resolve(false), 2000);
    assertEquals((await canvas.read("PUBLIC")).length, 1);
    assert((await render("second.txt")).includes("unconfirmed"));
    assertEquals(ids.length, 2);
    ack.resolve(true);
    assert((await first).includes("acknowledged"));
  } finally {
    clearTimeout(watchdog);
    ack.resolve(false);
    await first;
  }
});

Deno.test("Restored file receipts follow the assistant response and deleting a correction removes its rejected draft", async () => {
  const { chatHistoryEntries, truncateChatHistory } = await import("../../src/gateway/chat_history.ts");
  const store = createMessageStore(createMemoryStorage());
  const session_id = "receipt-test";
  const user = await store.append({ session_id, role: "user", content: "Edit the file", classification: "PUBLIC" });
  await store.append({ session_id, role: "tool_call", tool_name: "write_file", content: "Wrote 1 bytes to x.txt", classification: "INTERNAL" });
  const draft = await store.append({ session_id, role: "assistant", content: "First draft", reviewRedirected: true, classification: "PUBLIC" });
  const corrected = await store.append({ session_id, role: "assistant", content: "Corrected", classification: "INTERNAL" });
  const entries = chatHistoryEntries(await store.loadSession(session_id));
  assertEquals(entries[0].fileChanges, undefined);
  assertEquals(entries[0].taint, "PUBLIC");
  assertEquals(entries[1].reviewRedirected, true);
  assertEquals(entries[1].taint, "INTERNAL");
  assertEquals(entries[1].fileChanges?.[0].path, "x.txt");
  await assertRejects(() => truncateChatHistory(store, session_id,
    { action: "resume", headId: corrected.message_id, messageId: draft.message_id }, () => true));
  await truncateChatHistory(store, session_id,
    { action: "delete_response", headId: corrected.message_id, messageId: corrected.message_id }, () => true);
  assertEquals((await store.loadSession(session_id)).map(row => row.message_id), [user.message_id]);
});

Deno.test("An inline image fetch checks the exact active sequence and reads only its record", async () => {
  const { loadChatPreviewSource } = await import("../../src/gateway/chat_history.ts");
  const backing = createMemoryStorage();
  let reads = 0;
  const store = createMessageStore({ ...backing, get(key) { reads++; return backing.get(key); } });
  const session_id = "image-lookup";
  const image = { media_type: "image/png" as const, data: "AAAA" };
  for (let i = 0; i < 20; i++) await store.append({ session_id, role: "assistant", content: "", generatedImage: image, classification: "PUBLIC" });
  const row = (await store.loadSession(session_id)).at(-1)!;
  reads = 0;
  assertEquals(await loadChatPreviewSource(store, session_id, row.message_id, 0, row.sequence), { ...image, type: "base64" });
  assertEquals(reads, 1);
  assertEquals(await loadChatPreviewSource(store, session_id, row.message_id, 0, row.sequence - 1), undefined);
  await store.markCompacted(session_id, row.sequence, row.sequence);
  assertEquals(await loadChatPreviewSource(store, session_id, row.message_id, 0, row.sequence), undefined);
});

Deno.test("Trailing legacy receipts stay on their assistant response at the next turn and at end of history", async () => {
  const { chatHistoryEntries } = await import("../../src/gateway/chat_history.ts");
  const store = createMessageStore(createMemoryStorage());
  const session_id = "legacy-receipts";
  for (const file of ["first.ts", "last.ts"]) {
    await store.append({ session_id, role: "user", content: "Update the file", classification: "PUBLIC" });
    await store.append({ session_id, role: "assistant", content: "Updated", classification: "PUBLIC" });
    await store.append({ session_id, role: "tool_call", tool_name: "edit_file",
      content: `Edited ${file} (20 bytes written)`, classification: "INTERNAL" });
  }
  const entries = chatHistoryEntries(await store.loadSession(session_id));
  assertEquals(entries.map(entry => [entry.role, entry.taint, entry.fileChanges?.[0].path]), [
    ["user", "PUBLIC", undefined], ["assistant", "INTERNAL", "first.ts"],
    ["user", "PUBLIC", undefined], ["assistant", "INTERNAL", "last.ts"],
  ]);
});
