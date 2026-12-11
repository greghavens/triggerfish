/**
 * Owner-scoped, ephemeral local PTYs. The only production launcher is the isolated terminal transport.
 * @module
 */

import type { RE2JS } from "re2js";
import {
  startTerminal,
  terminalLifetime as lifetime,
  terminalOutputLimit as totalOutputLimit,
  type TerminalProjectSnapshot,
} from "./terminal_transport.ts";
import { TerminalOutput } from "./terminal_output.ts";
import {
  fields,
  openParameters,
  readParameters,
  scrollbackLimit,
  sendParameters,
  terminalDimensions,
  TerminalRequestError,
} from "./terminal_parameters.ts";

type Pty = Awaited<ReturnType<typeof startTerminal>>;
type Open = ReturnType<typeof openParameters>;
type Done = "prompt" | "quiet" | "timeout" | "exited";
export type TerminalNotice = {
  readonly session_id: string;
  readonly kind: "exit" | "watch" | "ready";
  readonly watch_index?: number;
  readonly exit_code?: number;
  readonly done_by?: Done;
  readonly stop_reason?: StopReason;
};
type StopReason = "idle" | "lifetime" | "output";
type Notify = (notice: TerminalNotice) => void;
export interface TerminalProjectOpening extends TerminalProjectSnapshot {
  /** Retained authority is independent of the request socket's lifetime. */
  readonly retained: () => boolean;
}
const unavailable = "Terminal session unavailable.";
const perScope = 4;
const slots = 16;
const idle = 30 * 60_000;
const retained = 5 * 60_000;
const codeScreenHistory = 512;
const now = () => performance.now();

function permitted(check: () => boolean) {
  try {
    return check() === true;
  } catch {
    return false;
  }
}
function requireCurrent(check: () => boolean) {
  if (!permitted(check)) throw new TerminalRequestError(unavailable);
}

/** Callers have a bounded wait; the live resource retains its quota until actual teardown. */
async function boundedClose(done: Promise<void>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      done,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() =>
          reject(
            new TerminalRequestError("Terminal teardown is still pending."),
          ), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

class Session {
  readonly id = crypto.randomUUID();
  readonly created = now();
  readonly buffer: TerminalOutput;
  readonly codeProject: boolean;
  lastUsed = this.created;
  lastOutput = this.created;
  exited?: number;
  exitedAt?: number;
  stopReason?: StopReason;
  private reader?: ReadableStreamDefaultReader<Uint8Array>;
  cursor = 0;
  cursorVersion = 0;
  closing = false;
  pty?: Pty;
  ready: Promise<void> = Promise.resolve();
  private reading?: Promise<void>;
  private closingTask?: Promise<void>;
  private nextWrite: Promise<unknown> = Promise.resolve();
  private pendingWrites = 0;
  private watchHits = new Set<number>();
  private notices: TerminalNotice[] = [];
  private changes = new Set<() => void>();

  constructor(
    readonly scope: string,
    readonly options: Open,
    readonly authority: () => boolean,
    readonly notify: Notify | undefined,
    readonly retire: () => void,
    private project?: TerminalProjectSnapshot,
  ) {
    this.buffer = new TerminalOutput(
      options.rows,
      options.cols,
      project ? codeScreenHistory : 0,
    );
    this.codeProject = project !== undefined;
  }
  active() {
    return !this.closing && permitted(this.authority);
  }
  terminate(reason: StopReason) {
    if (this.stopReason || this.closing || this.exited !== undefined) return;
    this.stopReason = reason;
    void this.pty?.close().catch(() => this.retire());
  }
  signalChange() {
    for (const wake of [...this.changes]) wake();
  }
  private notice(event: TerminalNotice) {
    if (!this.active()) return;
    this.notices.push(Object.freeze(event));
    try {
      void Promise.resolve(this.notify?.(event)).catch(() => {});
    } catch { /* Retain the bounded event for owner reads. */ }
  }
  events() {
    return this.notices.slice();
  }

  async start(call: () => boolean) {
    requireCurrent(call);
    try {
      this.pty = await startTerminal(
        this.options.command,
        this.options.rows,
        this.options.cols,
        call,
        {
          network: this.options.network,
          ...(this.options.proxy && { proxy: this.options.proxy }),
          ...(this.project && { project: this.project }),
        },
      );
    } catch {
      throw new TerminalRequestError("Isolated terminal unavailable.");
    } finally {
      this.project = undefined;
    }
    // Observe the exit promise even if the caller revoked authority during launch.
    const status = this.pty.status.catch(() => -1);
    requireCurrent(call);
    const stream = this.pty.output.getReader();
    this.reader = stream;
    this.reading = (async () => {
      try {
        for (;;) {
          const { done, value } = await stream.read();
          if (done) break;
          if (!value?.length) continue;
          if (!this.active()) {
            this.retire();
            return;
          }
          if (value.length > totalOutputLimit - this.buffer.total) {
            this.terminate("output");
            await stream.cancel();
            break;
          }
          for (let offset = 0; offset < value.length; offset += 4096) {
            await this.buffer.append(value.subarray(offset, offset + 4096));
            if (!this.active()) {
              this.retire();
              return;
            }
            this.lastOutput = now();
            if (this.watchHits.size < this.options.watch.length) {
              const tail = this.buffer.tail(8192);
              for (const [index, pattern] of this.options.watch.entries()) {
                if (
                  !this.watchHits.has(index) && pattern.matcher(tail).find()
                ) {
                  this.watchHits.add(index);
                  this.notice({
                    session_id: this.id,
                    kind: "watch",
                    watch_index: index,
                  });
                }
              }
            }
            this.signalChange();
          }
        }
        const code = await status;
        if (!this.active()) {
          this.retire();
          return;
        }
        this.stopReason ??= this.pty?.stopReason?.();
        this.exited = code;
        this.exitedAt = now();
        if (
          this.options.mode === "monitor" || this.options.mode === "dispatch"
        ) {
          this.notice({
            session_id: this.id,
            kind: "exit",
            exit_code: code,
            ...(this.stopReason ? { stop_reason: this.stopReason } : {}),
          });
        }
        this.signalChange();
      } catch {
        this.retire();
      } finally {
        stream.releaseLock();
        this.reader = undefined;
      }
    })();
  }

  private changed(ms: number, signal?: AbortSignal) {
    return new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.changes.delete(wake);
        signal?.removeEventListener("abort", wake);
        resolve();
      };
      const timer = setTimeout(wake, Math.max(1, ms));
      this.changes.add(wake);
      signal?.addEventListener("abort", wake, { once: true });
      if (signal?.aborted) wake();
    });
  }

  async wait(
    from: number,
    started: number,
    quiet: number,
    grace: number,
    timeout: number,
    prompt: RE2JS | undefined,
    current: () => boolean,
    signal?: AbortSignal,
  ): Promise<Done> {
    for (;;) {
      requireCurrent(current);
      if (this.exited !== undefined) return "exited";
      if (
        prompt && this.buffer.total > from &&
        prompt.matcher(this.buffer.tail(4096, from)).find()
      ) return "prompt";
      const clock = now();
      const quietAt = this.buffer.total > from
        ? Math.max(started, this.lastOutput) + quiet
        : started + Math.max(grace, quiet);
      if (clock >= started + timeout) return "timeout";
      if (clock >= quietAt) return "quiet";
      await this.changed(
        Math.min(started + timeout - clock, quietAt - clock, 250),
        signal,
      );
    }
  }

  dispatch() {
    void this.wait(
      0,
      now(),
      this.options.quiet,
      this.options.grace,
      120000,
      this.options.prompt,
      () => this.active(),
    )
      .then((done_by) => {
        if (done_by !== "exited") {
          this.notice({ session_id: this.id, kind: "ready", done_by });
        }
      }).catch(() => {});
  }

  write(
    request: ReturnType<typeof sendParameters>,
    current: () => boolean,
    signal?: AbortSignal,
  ) {
    if (this.pendingWrites >= 8) {
      throw new TerminalRequestError("Terminal input queue is full.");
    }
    this.pendingWrites++;
    const deadline = now() + request.timeout;
    const interruption = Promise.withResolvers<never>();
    let phase: "queued" | "writing" | "waiting" = "queued";
    let cancelled = false;
    const cancel = (message: string) => {
      if (cancelled) return;
      cancelled = true;
      if (phase === "writing") this.retire();
      interruption.reject(new TerminalRequestError(message));
    };
    const abort = () => cancel(unavailable);
    const clock = setTimeout(() => {
      if (phase !== "waiting") cancel("Terminal input timed out.");
    }, request.timeout);
    signal?.addEventListener("abort", abort, { once: true });
    const write = this.nextWrite.then(async () => {
      requireCurrent(current);
      if (cancelled || now() >= deadline) {
        throw new TerminalRequestError("Terminal input timed out.");
      }
      const pty = this.pty;
      if (!pty || this.stopReason || this.exited !== undefined) {
        throw new TerminalRequestError("The terminal is no longer running.");
      }
      const from = this.buffer.total;
      const started = now();
      phase = "writing";
      const guard = setInterval(() => {
        if (!permitted(current)) cancel(unavailable);
      }, 250);
      try {
        await pty.write(request.bytes);
      } catch {
        throw new TerminalRequestError("Unable to send terminal input.");
      } finally {
        clearInterval(guard);
      }
      requireCurrent(current);
      if (cancelled) throw new TerminalRequestError(unavailable);
      phase = "waiting";
      if (!request.wait) {
        return {
          session_id: this.id,
          sent: request.bytes.length,
          running: this.exited === undefined,
        };
      }
      const done_by = await this.wait(
        from,
        started,
        request.quiet,
        0,
        Math.max(0, deadline - started),
        request.prompt ?? this.options.prompt,
        current,
        signal,
      );
      requireCurrent(current);
      return {
        session_id: this.id,
        ...this.buffer.read(
          from,
          scrollbackLimit,
          8192,
          this.exited !== undefined,
        ),
        done_by,
        running: this.exited === undefined,
        ...(this.stopReason ? { stop_reason: this.stopReason } : {}),
      };
    }).finally(() => this.pendingWrites--);
    this.nextWrite = write.catch(() => {});
    return Promise.race([write, interruption.promise]).finally(() => {
      clearTimeout(clock);
      signal?.removeEventListener("abort", abort);
    });
  }

  close(): Promise<void> {
    if (this.closingTask) return this.closingTask;
    this.closing = true;
    this.signalChange();
    this.closingTask = (async () => {
      await this.ready.catch(() => {});
      const pty = this.pty;
      try {
        if (pty) {
          // Cancel stdout even if revocation happened before the output pump attached.
          const cancel = this.reader
            ? this.reader.cancel()
            : pty.output.cancel();
          await Promise.allSettled([cancel, pty.close(), this.reading]);
          this.exited = await pty.status.catch(() => -1);
        }
      } finally {
        this.buffer.dispose();
      }
    })();
    return this.closingTask;
  }
}

// Gate all chat managers together. Retiring processes keep their slots until teardown finishes.
const processSlots = new Set<Session>();

export function createTerminalSessions() {
  const sessions = new Map<string, Session>();
  const controlledCode = new Map<string, string>();
  const sourceFor = (ids: readonly string[]) => () =>
    ids.every((id) => sessions.get(id)?.active() === true);
  let shut = false;
  let sweep: ReturnType<typeof setInterval> | undefined;
  function stop(s: Session) {
    if (controlledCode.get(s.scope) === s.id) controlledCode.delete(s.scope);
    const result = s.close();
    void result.finally(() => {
      sessions.delete(s.id);
      processSlots.delete(s);
      if (!sessions.size && sweep !== undefined) {
        clearInterval(sweep);
        sweep = undefined;
      }
    }).catch(() => {});
    return result;
  }
  function reap() {
    const clock = now();
    for (const s of sessions.values()) {
      if (s.closing) continue;
      if (
        !s.active() ||
        (s.exitedAt !== undefined && clock - s.exitedAt >= retained)
      ) {
        void stop(s).catch(() => {});
      } else if (clock - s.created >= lifetime) s.terminate("lifetime");
      else if (clock - Math.max(s.lastUsed, s.lastOutput) >= idle) {
        s.terminate("idle");
      }
    }
  }
  function monitor() {
    if (sweep !== undefined) return;
    sweep = setInterval(reap, 250);
    Deno.unrefTimer(sweep);
  }

  async function run(
    name: string,
    args: Record<string, unknown>,
    scope: string,
    authority: () => boolean,
    signal: AbortSignal | undefined,
    notify: Notify | undefined,
    bind: (source: () => boolean) => void,
    stageRead: (commit: () => void) => void,
    project?: TerminalProjectOpening,
  ) {
    const call = () => !shut && !signal?.aborted && permitted(authority);
    requireCurrent(call);
    if (typeof scope !== "string" || !scope.length || scope.length > 4096) {
      throw new TerminalRequestError(unavailable);
    }
    reap();
    if (name === "shell_open") {
      const options = openParameters(args);
      if (
        [...processSlots].filter((s) => s.scope === scope).length >= perScope
      ) {
        throw new TerminalRequestError("Terminal session limit reached.");
      }
      if (processSlots.size >= slots) {
        throw new TerminalRequestError("Isolated terminal unavailable.");
      }
      const s: Session = new Session(
        scope,
        options,
        project?.retained ?? authority,
        notify,
        () => {
          void stop(s).catch(() => {});
        },
        project,
      );
      sessions.set(s.id, s);
      processSlots.add(s);
      bind(sourceFor([s.id]));
      monitor();
      const current = () => call() && s.active();
      const abort = () => {
        void stop(s).catch(() => {});
      };
      signal?.addEventListener("abort", abort, { once: true });
      try {
        s.ready = s.start(current);
        await s.ready;
        requireCurrent(current);
        if (options.mode === "interactive") {
          const done_by = await s.wait(
            0,
            now(),
            options.quiet,
            options.grace,
            120000,
            options.prompt,
            current,
            signal,
          );
          requireCurrent(current);
          return {
            session_id: s.id,
            state: s.exited === undefined ? "running" : "exited",
            done_by,
            ...(s.stopReason && { stop_reason: s.stopReason }),
            ...s.buffer.read(0, scrollbackLimit, 32768, s.exited !== undefined),
            running: s.exited === undefined,
          };
        }
        if (options.mode === "dispatch") s.dispatch();
        return {
          session_id: s.id,
          state: s.exited === undefined ? "running" : "exited",
          ...(options.mode === "dispatch" && { dispatched: true }),
          ...(options.mode === "monitor" &&
            { monitoring: options.watch.length }),
        };
      } catch (error) {
        await boundedClose(stop(s)).catch(() => {});
        throw error;
      } finally {
        signal?.removeEventListener("abort", abort);
      }
    }
    if (name === "shell_list") {
      fields(args, []);
      const entries = [...sessions.values()].filter((s) =>
        s.scope === scope && s.pty && s.active()
      );
      bind(sourceFor(entries.map((s) => s.id)));
      return {
        sessions: entries.map((s) => ({
          session_id: s.id,
          command: s.options.command,
          mode: s.options.mode,
          state: s.exited === undefined ? "running" : "exited",
          idle_ms: Math.floor(now() - Math.max(s.lastUsed, s.lastOutput)),
          events: s.events(),
          ...(s.stopReason && { stop_reason: s.stopReason }),
        })),
      };
    }
    const s = typeof args.session_id === "string"
      ? sessions.get(args.session_id)
      : undefined;
    if (!s || s.scope !== scope || !s.pty || !s.active()) {
      throw new TerminalRequestError(unavailable);
    }
    const current = () => call() && s.active();
    bind(name === "shell_close" ? s.authority : sourceFor([s.id]));
    requireCurrent(current);
    s.lastUsed = now();
    if (name === "shell_close") {
      fields(args, ["session_id"]);
      await boundedClose(stop(s));
      requireCurrent(call);
      return { closed: s.id, exit_code: s.exited ?? null };
    }
    if (name === "shell_read") {
      const request = readParameters(args);
      const common = {
        ...(s.stopReason && { stop_reason: s.stopReason }),
        running: s.exited === undefined,
        events: s.events(),
        ...(s.exited !== undefined && { exit_code: s.exited }),
      };
      if (request.view === "screen") {
        return { view: "screen", ...s.buffer.screen(), ...common };
      }
      const page = s.buffer.read(
        request.since ?? s.cursor,
        request.drain ? scrollbackLimit : request.maxLines,
        request.drain ? scrollbackLimit : request.maxBytes,
        s.exited !== undefined,
      );
      requireCurrent(current);
      const { id, cursorVersion } = s;
      const next = page.cursor;
      stageRead(() => {
        const session = sessions.get(id);
        if (session && session.cursorVersion === cursorVersion) {
          session.cursor = next;
          session.cursorVersion++;
        }
      });
      return {
        view: "stream",
        ...page,
        ...common,
        ...(s.codeProject && { more: next < s.buffer.total }),
      };
    }
    if (name === "shell_send") {
      if (args.rows !== undefined || args.cols !== undefined) {
        fields(args, ["session_id", "rows", "cols"]);
        if (args.rows === undefined || args.cols === undefined) {
          throw new TerminalRequestError(
            "Provide both terminal rows and columns.",
          );
        }
        const { rows, cols } = terminalDimensions(args);
        const resized = !s.stopReason && s.exited === undefined &&
          await s.pty.resize(rows, cols);
        requireCurrent(current);
        if (resized) {
          s.buffer.resize(rows, cols);
          if (s.codeProject) controlledCode.set(s.scope, s.id);
        }
        return { running: resized };
      }
      const request = sendParameters(args);
      const result = await s.write(request, current, signal);
      requireCurrent(current);
      if (s.codeProject) controlledCode.set(s.scope, s.id);
      return result;
    }
    throw new TerminalRequestError("Unknown terminal operation.");
  }
  return {
    observeControlledCodeTerminal(
      scope: string,
      lines: unknown,
      current: () => boolean,
      signal?: AbortSignal,
    ) {
      const mayRead = () => !shut && !signal?.aborted && permitted(current);
      requireCurrent(mayRead);
      if (
        lines !== undefined &&
        (typeof lines !== "number" || !Number.isSafeInteger(lines) ||
          lines < 1 || lines > 65_535)
      ) {
        throw new TerminalRequestError(
          "Choose a terminal line count between 1 and 65535.",
        );
      }
      reap();
      const id = controlledCode.get(scope);
      const session = id === undefined ? undefined : sessions.get(id);
      if (
        !session || !session.active() || session.scope !== scope ||
        !session.codeProject
      ) {
        return null;
      }
      const { screen, rows, cols, cursor } = session.buffer.screen(lines);
      requireCurrent(mayRead);
      return {
        terminal: session.id,
        running: session.exited === undefined && !session.stopReason,
        screen: {
          text: screen,
          rows,
          cols,
          cursor: { x: cursor.col, y: cursor.row },
        },
      };
    },
    async execute(
      name: string,
      args: Record<string, unknown>,
      scope: string,
      current: () => boolean,
      signal?: AbortSignal,
      notify?: Notify,
      bindResponseSource?: (check: () => boolean) => void,
      afterApprovedResponse?: (
        commit: (approved: string) => Promise<void>,
      ) => void,
      project?: TerminalProjectOpening,
    ): Promise<string> {
      let provisional: Session | undefined;
      try {
        let sourceCurrent: () => boolean = () => true;
        let advanceCursor: (() => void) | undefined;
        const result = await run(
          name,
          args,
          scope,
          current,
          signal,
          notify,
          (source) => {
            sourceCurrent = source;
          },
          (commit) => {
            advanceCursor = commit;
          },
          project,
        );
        if (
          name === "shell_open" && "session_id" in result &&
          typeof result.session_id === "string"
        ) provisional = sessions.get(result.session_id);
        if (
          shut || signal?.aborted || !permitted(current) ||
          !permitted(sourceCurrent)
        ) {
          throw new TerminalRequestError(unavailable);
        }
        bindResponseSource?.(sourceCurrent);
        if (
          shut || signal?.aborted || !permitted(current) ||
          !permitted(sourceCurrent)
        ) {
          throw new TerminalRequestError(unavailable);
        }
        const output = JSON.stringify(result);
        if (advanceCursor && afterApprovedResponse) {
          afterApprovedResponse((approved) => {
            if (
              approved === output && !shut && !signal?.aborted &&
              permitted(current) && permitted(sourceCurrent)
            ) {
              advanceCursor?.();
            }
            return Promise.resolve();
          });
        } else {
          advanceCursor?.();
        }
        return output;
      } catch (error) {
        if (provisional) await boundedClose(stop(provisional)).catch(() => {});
        return "Error: " + ((!shut && !signal?.aborted && permitted(current) &&
            error instanceof TerminalRequestError)
          ? error.message
          : unavailable);
      }
    },
    /** Private harness cleanup for an open whose POST was never committed. */
    async discardUnpublished(id: string, scope: string): Promise<void> {
      const session = sessions.get(id);
      if (session?.scope === scope) {
        await boundedClose(stop(session)).catch(() => {});
      }
    },
    async closeScope(scope: string, includeChildren = false): Promise<void> {
      const owned = [...sessions.values()].filter((session) =>
        session.scope === scope ||
        (includeChildren && session.scope.startsWith(scope))
      );
      await boundedClose(Promise.all(owned.map(stop)).then(() => {}));
    },
    async close() {
      shut = true;
      await boundedClose(
        Promise.all([...sessions.values()].map(stop)).then(() => {}),
      );
    },
  };
}
