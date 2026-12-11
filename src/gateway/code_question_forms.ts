/** Durable owner forms and socket reattachment for classified Code sessions. */
import { AsyncLocalStorage } from "node:async_hooks";
import type { StorageProvider } from "../core/storage/provider.ts";
import type { ChatEventSender } from "../core/types/chat_event.ts";
import {
  type OwnerQuestionForm,
  type OwnerQuestionStatus,
  questionMessage,
} from "../core/types/owner_question.ts";
import {
  parseOwnerQuestionSelection,
  withOwnerQuestionForm,
} from "./owner_question.ts";
import { retryStorageCleanup } from "./storage_cleanup.ts";

type Binding = {
  readonly endpoint: object;
  readonly current: () => boolean;
  readonly deliver: ChatEventSender;
  readonly signal: AbortSignal;
};
type FormScope = Omit<OwnerQuestionForm, "fields">;
type FormRecord = {
  readonly nonce: string;
  readonly form: OwnerQuestionForm;
  readonly status: OwnerQuestionStatus;
  readonly created: number;
  readonly answer?: string;
  readonly delivered?: boolean;
};

export function codeFormAnswer(
  form: OwnerQuestionForm,
  raw: unknown,
): string | null {
  const { fields } = form;
  if (!Array.isArray(raw) || raw.length !== fields.length) return null;
  const answers = fields.map((field, index) => ({
    question: field.question,
    selected: parseOwnerQuestionSelection(raw[index], field),
  }));
  return answers.some((answer) => answer.selected === null)
    ? null
    : JSON.stringify({ answers });
}

export function codeFormPrompt(form: OwnerQuestionForm): string {
  return JSON.stringify(form.fields);
}

function showForm(record: FormRecord, send: ChatEventSender) {
  send({
    type: "owner_question",
    nonce: record.nonce,
    message: record.form.fields.map(questionMessage).join("\n\n"),
    form: record.form,
  });
}

export function createCodeQuestionForms(storage: StorageProvider) {
  const turns = new Map<string, ReturnType<typeof start>>();
  const writes = new Map<string, Promise<void>>();
  const keyPrefix = (channel: string) => "coding-question:" + channel + ":";
  const key = (channel: string, nonce: string) => keyPrefix(channel) + nonce;
  const get = async (channel: string, nonce: string) => {
    const value = await storage.get(key(channel, nonce));
    return value ? JSON.parse(value) as FormRecord : undefined;
  };
  const list = async (channel: string) =>
    (await Promise.all(
      (await storage.list(keyPrefix(channel))).map(async (storageKey) => {
        const value = await storage.get(storageKey);
        return value ? JSON.parse(value) as FormRecord : undefined;
      }),
    )).filter((record): record is FormRecord => !!record)
      .sort((a, b) => a.created - b.created || a.nonce.localeCompare(b.nonce));

  async function replace(
    channel: string,
    record: FormRecord,
    next: FormRecord,
  ) {
    const id = key(channel, record.nonce);
    const before = JSON.stringify(record);
    const after = JSON.stringify(next);
    if (storage.compareAndSet) {
      return await retryStorageCleanup(() =>
        storage.compareAndSet!(id, before, after)
      );
    }
    const previous = writes.get(id);
    const done = Promise.withResolvers<void>();
    writes.set(id, done.promise);
    await previous;
    try {
      return await retryStorageCleanup(async () => {
        if (await storage.get(id) !== before) return false;
        await storage.set(id, after);
        return true;
      });
    } finally {
      if (writes.get(id) === done.promise) writes.delete(id);
      done.resolve();
    }
  }

  async function settle(
    channel: string,
    record: FormRecord,
    outcome: string | null,
  ) {
    if (record.status !== "pending") return false;
    return await replace(channel, record, {
      ...record,
      status: outcome === null ? "cancelled" : "answered",
      ...(outcome !== null && { answer: outcome }),
    });
  }

  async function delivered(channel: string, records: readonly FormRecord[]) {
    for (const record of records) {
      await replace(channel, record, { ...record, delivered: true });
    }
  }

  function start(channelPrefix: string, scope: FormScope, initial: Binding) {
    const channel = channelPrefix + scope.session;
    const turnId = channelPrefix + scope.requestId;
    const controller = new AbortController();
    const finished = Promise.withResolvers<void>();
    const replayAuthority = new AsyncLocalStorage<Binding>();
    const pending = new Map<string, {
      readonly record: FormRecord;
      readonly replay: (candidate: Binding) => Promise<boolean>;
      readonly answer: (
        source: Binding,
        raw: unknown,
        clipboard: boolean,
      ) => Promise<void>;
    }>();
    const answered: string[] = [];
    let binding: Binding | undefined;
    let unwatch: (() => void) | undefined;
    let rebinding = false;
    const current = () =>
      (replayAuthority.getStore() ?? binding)?.current() ?? false;
    const send: ChatEventSender = (event) => {
      if (binding?.current()) binding.deliver(event);
    };
    const bind = (source: Binding) => {
      binding = source;
      const lost = () => {
        unwatch?.();
        unwatch = undefined;
        if (source.signal.reason === "client_disconnected") {
          binding = undefined;
          if (pending.size) return;
        }
        controller.abort(source.signal.reason);
      };
      source.signal.addEventListener("abort", lost, { once: true });
      unwatch = () => source.signal.removeEventListener("abort", lost);
      if (source.signal.aborted) lost();
    };
    bind(initial);

    const startForm: Parameters<typeof withOwnerQuestionForm>[0] = async (
      fields,
      signal,
      isCurrent,
      authorize,
      acceptClipboard,
    ) => {
      if (!current() || !isCurrent() || signal.aborted || pending.size >= 4) {
        return "Question cancelled.";
      }
      const form: OwnerQuestionForm = { ...scope, fields };
      const prompt = codeFormPrompt(form);
      if (
        !await authorize("question", prompt) || !current() || !isCurrent() ||
        signal.aborted || pending.size >= 4
      ) return "Error: Question delivery was denied.";
      const nonce = crypto.randomUUID();
      const record = {
        nonce,
        form,
        status: "pending",
        created: Date.now(),
      } satisfies FormRecord;
      const wait = AbortSignal.any([
        signal,
        controller.signal,
        AbortSignal.timeout(300_000),
      ]);
      const result = Promise.withResolvers<string | null>();
      const ready = Promise.withResolvers<boolean>();
      let status: OwnerQuestionStatus = "pending";
      let responding = false;
      let committing: Promise<boolean> | undefined;
      const expired = () => result.resolve(null);
      const invalid = (message: string) =>
        send({ type: "owner_question_invalid", nonce, message });
      pending.set(nonce, {
        record,
        async replay(candidate) {
          if (
            !await ready.promise || wait.aborted || candidate.signal.aborted ||
            !candidate.current()
          ) return false;
          // Only the policy call sees the candidate endpoint before attachment.
          return await replayAuthority.run(
            candidate,
            async () =>
              await authorize("question", prompt) && current() && isCurrent() &&
              !wait.aborted && pending.has(nonce),
          );
        },
        async answer(source, raw, clipboard) {
          if (responding || wait.aborted || !current() || !isCurrent()) return;
          if (
            raw !== null && clipboard && acceptClipboard && !acceptClipboard()
          ) {
            invalid(
              "The workspace classification policy blocks this clipboard input.",
            );
            return;
          }
          const answer = raw === null ? null : codeFormAnswer(form, raw);
          if (raw !== null && answer === null) {
            invalid("Answer every question before submitting.");
            return;
          }
          responding = true;
          try {
            const allowed = answer === null ||
              await authorize("answer", answer);
            if (!isCurrent() || binding !== source || wait.aborted) return;
            if (!allowed) {
              invalid("The answer was withheld by policy.");
              return;
            }
            committing = settle(channel, record, answer).then((saved) => {
              if (saved) status = answer === null ? "cancelled" : "answered";
              return saved;
            });
            if (!await committing) {
              invalid("This question has already settled.");
              expired();
              return;
            }
            if (binding !== source || wait.aborted || !isCurrent()) {
              return expired();
            }
            if (answer !== null) answered.push(nonce);
            result.resolve(answer);
          } catch {
            if (binding === source && !wait.aborted) {
              invalid("The answer could not be recorded.");
            }
          } finally {
            responding = false;
          }
        },
      });
      if (wait.aborted) expired();
      else wait.addEventListener("abort", expired, { once: true });
      try {
        await retryStorageCleanup(() =>
          storage.set(key(channel, nonce), JSON.stringify(record))
        );
        ready.resolve(true);
        if (!wait.aborted) showForm(record, send);
        return await result.promise ?? "Question cancelled.";
      } finally {
        ready.resolve(false);
        pending.delete(nonce);
        wait.removeEventListener("abort", expired);
        await committing?.catch(() => {});
        if (current() && status === "pending") {
          if (await settle(channel, record, null)) status = "cancelled";
        }
        if (current()) send({ type: "owner_question_closed", nonce, status });
        else if (!pending.size) controller.abort("question_connection_expired");
      }
    };

    const turn = {
      current,
      signal: controller.signal,
      send,
      run<T>(operation: () => T): T {
        return withOwnerQuestionForm(startForm, operation);
      },
      async attach(candidate: Binding) {
        if (
          !pending.size || binding || rebinding || controller.signal.aborted ||
          candidate.signal.aborted || !candidate.current()
        ) return false;
        rebinding = true;
        try {
          const approved: FormRecord[] = [];
          for (const form of pending.values()) {
            if (await form.replay(candidate)) approved.push(form.record);
          }
          const available = approved.filter((form) => pending.has(form.nonce));
          if (
            !available.length || controller.signal.aborted ||
            candidate.signal.aborted || !candidate.current()
          ) return false;
          bind(candidate);
          for (const form of available) showForm(form, send);
          return true;
        } finally {
          rebinding = false;
        }
      },
      async reply(
        endpoint: object,
        nonce: string,
        raw: unknown,
        clipboard: boolean,
      ) {
        if (binding?.endpoint !== endpoint || rebinding) return;
        const form = pending.get(nonce);
        if (form) await form.answer(binding, raw, clipboard);
        else send({ type: "owner_question_closed", nonce });
      },
      async wait(signal: AbortSignal) {
        if (signal.aborted) return;
        const lost = Promise.withResolvers<void>();
        const stop = () => lost.resolve();
        signal.addEventListener("abort", stop, { once: true });
        try {
          await Promise.race([finished.promise, lost.promise]);
        } finally {
          signal.removeEventListener("abort", stop);
        }
      },
      async complete() {
        const records = await Promise.all(
          answered.map((nonce) => get(channel, nonce)),
        );
        await delivered(
          channel,
          records.filter((record): record is FormRecord => !!record),
        );
      },
      finish() {
        unwatch?.();
        binding = undefined;
        controller.abort("question_turn_finished");
        if (turns.get(turnId) === turn) turns.delete(turnId);
        finished.resolve();
      },
      session: scope.session,
    };
    turns.set(turnId, turn);
    return turn;
  }

  return {
    start,
    getTurn: (channelPrefix: string, requestId: string) =>
      turns.get(channelPrefix + requestId),
    get,
    list,
    showForm,
    settle,
    delivered,
    async purge(channel: string) {
      for (const id of await storage.list(keyPrefix(channel))) {
        await storage.delete(id);
      }
    },
  };
}
