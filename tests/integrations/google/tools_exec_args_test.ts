/**
 * Google Workspace executor argument-forwarding tests.
 *
 * Asserts the exact options each executor passes to its stubbed service:
 * max_results defaults and pass-through, and Gmail cc/bcc field mapping.
 *
 * @module
 */

import { assertEquals } from "@std/assert";
import { listGoogleCalendarEvents } from "../../../src/integrations/google/calendar/mod.ts";
import { queryGoogleDrive } from "../../../src/integrations/google/drive/mod.ts";
import {
  queryGmailMessages,
  sendGmailMessage,
} from "../../../src/integrations/google/gmail/mod.ts";
import { listGoogleTasks } from "../../../src/integrations/google/tasks/mod.ts";
import type {
  CalendarListOptions,
  CalendarService,
  DriveSearchOptions,
  DriveService,
  GmailSearchOptions,
  GmailSendOptions,
  GmailService,
  TaskListOptions,
  TasksService,
} from "../../../src/integrations/google/types.ts";

// ─── Capturing stubs ────────────────────────────────────────────────────────

function unexpectedCall(method: string): Promise<never> {
  return Promise.reject(new Error(`Stub service: unexpected call ${method}`));
}

function createCapturingGmail(
  searches: GmailSearchOptions[],
  sends: GmailSendOptions[],
): GmailService {
  return {
    search: (options) => {
      searches.push(options);
      return Promise.resolve({ ok: true, value: [] });
    },
    read: () => unexpectedCall("gmail.read"),
    send: (options) => {
      sends.push(options);
      return Promise.resolve({ ok: true, value: { id: "sent1" } });
    },
    label: () => unexpectedCall("gmail.label"),
  };
}

function createCapturingCalendar(
  lists: CalendarListOptions[],
): CalendarService {
  return {
    list: (options) => {
      lists.push(options);
      return Promise.resolve({ ok: true, value: [] });
    },
    create: () => unexpectedCall("calendar.create"),
    update: () => unexpectedCall("calendar.update"),
  };
}

function createCapturingTasks(lists: TaskListOptions[]): TasksService {
  return {
    list: (options) => {
      lists.push(options);
      return Promise.resolve({ ok: true, value: [] });
    },
    create: () => unexpectedCall("tasks.create"),
    complete: () => unexpectedCall("tasks.complete"),
  };
}

function createCapturingDrive(searches: DriveSearchOptions[]): DriveService {
  return {
    search: (options) => {
      searches.push(options);
      return Promise.resolve({ ok: true, value: [] });
    },
    read: () => unexpectedCall("drive.read"),
  };
}

async function captureGmailSearch(
  input: Record<string, unknown>,
): Promise<GmailSearchOptions[]> {
  const searches: GmailSearchOptions[] = [];
  await queryGmailMessages(createCapturingGmail(searches, []), input);
  return searches;
}

async function captureGmailSend(
  input: Record<string, unknown>,
): Promise<GmailSendOptions[]> {
  const sends: GmailSendOptions[] = [];
  await sendGmailMessage(createCapturingGmail([], sends), input);
  return sends;
}

async function captureCalendarList(
  input: Record<string, unknown>,
): Promise<CalendarListOptions[]> {
  const lists: CalendarListOptions[] = [];
  await listGoogleCalendarEvents(createCapturingCalendar(lists), input);
  return lists;
}

async function captureTasksList(
  input: Record<string, unknown>,
): Promise<TaskListOptions[]> {
  const lists: TaskListOptions[] = [];
  await listGoogleTasks(createCapturingTasks(lists), input);
  return lists;
}

async function captureDriveSearch(
  input: Record<string, unknown>,
): Promise<DriveSearchOptions[]> {
  const searches: DriveSearchOptions[] = [];
  await queryGoogleDrive(createCapturingDrive(searches), input);
  return searches;
}

// ─── Calendar list ──────────────────────────────────────────────────────────

Deno.test("calendar_list args: max_results defaults to 10 when absent", async () => {
  assertEquals(await captureCalendarList({}), [{
    timeMin: undefined,
    timeMax: undefined,
    maxResults: 10,
    calendarId: undefined,
  }]);
});

Deno.test("calendar_list args: explicit max_results is passed through", async () => {
  const calls = await captureCalendarList({ max_results: 3 });
  assertEquals(calls.map((c) => c.maxResults), [3]);
});

Deno.test("calendar_list args: non-number max_results falls back to 10", async () => {
  const calls = await captureCalendarList({ max_results: "3" });
  assertEquals(calls.map((c) => c.maxResults), [10]);
});

// ─── Tasks list ─────────────────────────────────────────────────────────────

Deno.test("tasks_list args: max_results defaults to 20 when absent", async () => {
  assertEquals(await captureTasksList({}), [{
    taskListId: undefined,
    showCompleted: undefined,
    maxResults: 20,
  }]);
});

Deno.test("tasks_list args: explicit max_results is passed through", async () => {
  const calls = await captureTasksList({ max_results: 7 });
  assertEquals(calls.map((c) => c.maxResults), [7]);
});

Deno.test("tasks_list args: non-number max_results falls back to 20", async () => {
  const calls = await captureTasksList({ max_results: null });
  assertEquals(calls.map((c) => c.maxResults), [20]);
});

// ─── Gmail search ───────────────────────────────────────────────────────────

Deno.test("gmail_search args: max_results defaults to 10 when absent", async () => {
  assertEquals(await captureGmailSearch({ query: "from:a" }), [{
    query: "from:a",
    maxResults: 10,
  }]);
});

Deno.test("gmail_search args: explicit max_results is passed through", async () => {
  const calls = await captureGmailSearch({ query: "q", max_results: 4 });
  assertEquals(calls, [{ query: "q", maxResults: 4 }]);
});

Deno.test("gmail_search args: non-number max_results falls back to 10", async () => {
  const calls = await captureGmailSearch({ query: "q", max_results: "4" });
  assertEquals(calls, [{ query: "q", maxResults: 10 }]);
});

// ─── Gmail send ─────────────────────────────────────────────────────────────

const SEND_BASE = { to: "a@example.com", subject: "s", body: "b" };

Deno.test("gmail_send args: cc and bcc are passed to their own fields", async () => {
  const calls = await captureGmailSend({
    ...SEND_BASE,
    cc: "cc@example.com",
    bcc: "bcc@example.com",
  });
  assertEquals(calls, [{
    ...SEND_BASE,
    cc: "cc@example.com",
    bcc: "bcc@example.com",
  }]);
});

Deno.test("gmail_send args: absent cc and bcc are undefined", async () => {
  const calls = await captureGmailSend(SEND_BASE);
  assertEquals(calls, [{ ...SEND_BASE, cc: undefined, bcc: undefined }]);
});

Deno.test("gmail_send args: only bcc set leaves cc undefined", async () => {
  const calls = await captureGmailSend({
    ...SEND_BASE,
    bcc: "bcc@example.com",
  });
  assertEquals(calls, [{
    ...SEND_BASE,
    cc: undefined,
    bcc: "bcc@example.com",
  }]);
});

Deno.test("gmail_send args: non-string cc and bcc become undefined", async () => {
  const calls = await captureGmailSend({ ...SEND_BASE, cc: 5, bcc: null });
  assertEquals(calls, [{ ...SEND_BASE, cc: undefined, bcc: undefined }]);
});

// ─── Drive search ───────────────────────────────────────────────────────────

Deno.test("drive_search args: max_results defaults to 10 when absent", async () => {
  assertEquals(await captureDriveSearch({ query: "report" }), [{
    query: "report",
    maxResults: 10,
  }]);
});

Deno.test("drive_search args: explicit max_results is passed through", async () => {
  const calls = await captureDriveSearch({ query: "q", max_results: 4 });
  assertEquals(calls, [{ query: "q", maxResults: 4 }]);
});

Deno.test("drive_search args: non-number max_results falls back to 10", async () => {
  const calls = await captureDriveSearch({ query: "q", max_results: true });
  assertEquals(calls, [{ query: "q", maxResults: 10 }]);
});
