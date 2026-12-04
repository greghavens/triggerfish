import { assert, assertEquals, assertMatch, assertThrows } from "@std/assert";
import {
  createTerminalSessions,
  type TerminalNotice,
} from "../../src/exec/terminal_sessions.ts";
import { TerminalOutput } from "../../src/exec/terminal_output.ts";
import {
  openParameters,
  readParameters,
  scrollbackLimit,
  sendParameters,
} from "../../src/exec/terminal_parameters.ts";

const enc = new TextEncoder();
const allow = () => true;
async function until(check: () => boolean | Promise<boolean>) {
  const deadline = performance.now() + 4000;
  while (!await check()) {
    assert(
      performance.now() < deadline,
      "Timed out waiting for terminal state.",
    );
    await new Promise((r) => setTimeout(r, 20));
  }
}

Deno.test("terminal input preserves named keys, hex and bracketed paste; malformed requests fail before use", () => {
  const result = sendParameters({
    text: "hello",
    submit: true,
    keys: ["TAB", "ctrl+c", "ctrl+[", "ctrl+\\"],
    hex: ["0xFF", "0a"],
    paste: "a\nb",
  });
  assertEquals([...result.bytes], [
    ...enc.encode("hello\r\t\x03\x1b\x1c"),
    255,
    10,
    ...enc.encode("\x1b[200~a\nb\x1b[201~"),
  ]);
  for (
    const request of [
      { hex: ["zz"] },
      { keys: ["ctrl+99"] },
      { text: "x", wait: 0 },
      { text: "a".repeat(16385) },
      {},
    ]
  ) {
    assertThrows(() => sendParameters(request));
  }
  for (
    const request of [
      { command: "printf hi", mode: "monitor" },
      { command: "printf hi", watch: ["hi"] },
      { command: "printf hi", prompt_regex: "(a)\\1" },
      { command: "ok", rows: 800 },
    ]
  ) assertThrows(() => openParameters(request));
  assertThrows(() => readParameters({ view: "screen", since_cursor: 0 }));
});

Deno.test("starting a terminal requires an explicit nonempty command", () => {
  for (const command of [undefined, "", " \n\t "]) {
    assertThrows(
      () => openParameters({ command, mode: "interactive", quiet_ms: 100000 }),
      Error,
      "Pass a nonempty command",
    );
  }
  assertThrows(
    () => openParameters({ command: "printf '\0'" }),
    Error,
    "cannot contain NUL bytes",
  );
  assertEquals(openParameters({ command: "/bin/sh" }).command, "/bin/sh");
});

Deno.test("terminal output pages keep byte cursors and a real VT cursor, screen and alternate buffer", async () => {
  const output = new TerminalOutput(4, 12);
  try {
    await output.append(enc.encode("abc\rXY\x1b[2;2Hworld"));
    assertEquals(output.screen().screen.split("\n").slice(0, 2), [
      "XYc",
      " world",
    ]);
    assertEquals(output.screen().cursor, { row: 1, col: 6 });
    await output.append(enc.encode("\x1b[?1049hALT\x1b[?1049l"));
    assertEquals(output.screen().screen.split("\n")[0], "XYc");
    const first = output.total;
    await output.append(enc.encode("a\n\u00e9z"));
    const one = output.read(first, 1, 100, true);
    assertEquals(one, { output: "a\n", cursor: first + 2, omitted: false });
    assertThrows(() => output.read(one.cursor, 1, 1, true));
    assertEquals(output.read(one.cursor, 1, 2, true).output, "\u00e9");
    await output.append(new Uint8Array(scrollbackLimit + 50).fill(120));
    const evicted = output.read(0, 4, 12, true);
    assertEquals(evicted.omitted, true);
    assertEquals(evicted.output, "x".repeat(12));
  } finally {
    output.dispose();
  }
});

Deno.test({
  name:
    "isolated terminal persists between hook calls and keeps input, output and close in one owner scope",
  ignore: Deno.build.os !== "linux",
  async fn() {
    const manager = createTerminalSessions();
    const run = (
      name: string,
      args: Record<string, unknown>,
      scope = "owner:internal",
    ) => manager.execute(name, args, scope, allow);
    try {
      const opened = JSON.parse(
        await run("shell_open", {
          command:
            "printf 'ready>'; read line; printf 'received:%s' \"$line\"; exit 7",
          mode: "interactive",
          prompt_regex: "ready>$",
          rows: 8,
          cols: 32,
        }),
      );
      assertEquals(opened.done_by, "prompt");
      assertEquals(opened.output, "ready>");
      const id = opened.session_id;
      assertEquals(
        JSON.parse(await run("shell_list", {})).sessions.map((
          entry: { session_id: string },
        ) => entry.session_id),
        [id],
      );
      assertEquals(
        JSON.parse(await run("shell_list", {}, "other")).sessions,
        [],
      );
      for (
        const [name, extra] of [["shell_read", {}], ["shell_send", {
          text: "unexpected",
          submit: true,
        }], ["shell_close", {}]] as const
      ) {
        assertMatch(
          await run(name, { session_id: id, ...extra }, "other"),
          /^Error:/,
        );
      }
      const sent = JSON.parse(
        await run("shell_send", {
          session_id: id,
          text: "local",
          submit: true,
          timeout_ms: 5000,
        }),
      );
      assertEquals(sent.done_by, "exited");
      assert(sent.output.includes("received:local"));
      const page = JSON.parse(
        await run("shell_read", {
          session_id: id,
          drain: true,
          since_cursor: 0,
        }),
      );
      assertEquals(page.exit_code, 7);
      assertEquals(
        JSON.parse(await run("shell_read", { session_id: id })).output,
        "",
      );
      const screen = JSON.parse(
        await run("shell_read", { session_id: id, view: "screen" }),
      );
      assert(screen.screen.includes("received:local"));
      assertEquals(screen.rows, 8);
      assertEquals(
        JSON.parse(await run("shell_close", { session_id: id })).exit_code,
        7,
      );
      assertMatch(await run("shell_read", { session_id: id }), /^Error:/);
    } finally {
      await manager.close();
    }
  },
});

Deno.test({
  name:
    "monitor and dispatch emit bounded owner-scoped metadata; revocation closes the handle",
  ignore: Deno.build.os !== "linux",
  async fn() {
    const manager = createTerminalSessions();
    const notices: TerminalNotice[] = [];
    let authorized = true;
    const active = () => authorized;
    const run = (name: string, args: Record<string, unknown>) =>
      manager.execute(
        name,
        args,
        "owner:restricted",
        active,
        undefined,
        (event) => notices.push(event),
      );
    try {
      const opened = JSON.parse(
        await run("shell_open", {
          command:
            "printf 'private-match'; read answer; printf 'private-match'; exit 4",
          mode: "monitor",
          watch: ["private-[a-z]+"],
        }),
      );
      await until(() =>
        notices.some((n) =>
          n.session_id === opened.session_id && n.kind === "watch"
        )
      );
      await run("shell_send", {
        session_id: opened.session_id,
        text: "ok",
        submit: true,
        wait: false,
      });
      await until(() =>
        notices.some((n) =>
          n.session_id === opened.session_id && n.kind === "exit"
        )
      );
      assertEquals(notices.filter((n) => n.kind === "watch").length, 1);
      assert(!JSON.stringify(notices).includes("private"));
      const ongoing = JSON.parse(
        await run("shell_open", {
          command: "printf ready; read answer",
          mode: "dispatch",
          prompt_regex: "ready$",
        }),
      );
      await until(() =>
        notices.some((n) =>
          n.session_id === ongoing.session_id && n.kind === "ready"
        )
      );
      const count = notices.length;
      authorized = false;
      assertMatch(
        await manager.execute(
          "shell_open",
          { command: "printf unavailable" },
          "owner:restricted",
          active,
        ),
        /^Error:/,
      );
      assertMatch(
        await manager.execute(
          "shell_read",
          { session_id: ongoing.session_id },
          "owner:restricted",
          allow,
        ),
        /^Error:/,
      );
      assertEquals(notices.length, count);
      assertEquals(
        JSON.parse(
          await manager.execute("shell_list", {}, "owner:restricted", allow),
        ).sessions,
        [],
      );
    } finally {
      await manager.close();
    }
  },
});

Deno.test({
  name:
    "concurrent opens reserve quota before launch and cached results expire with their owning terminal",
  ignore: Deno.build.os !== "linux",
  async fn() {
    const manager = createTerminalSessions();
    const validated: (() => boolean)[] = [];
    const bind = (check: () => boolean) => validated.push(check);
    const open = () =>
      manager.execute(
        "shell_open",
        { command: "read value" },
        "owner:internal",
        allow,
        undefined,
        undefined,
        bind,
      );
    try {
      const results = await Promise.all(Array.from({ length: 5 }, open));
      const successful = results.filter((value) => !value.startsWith("Error:"))
        .map((value) => JSON.parse(value));
      assertEquals(successful.length, 4);
      assertEquals(
        results.filter((value) => value.includes("limit reached")).length,
        1,
      );
      await manager.execute(
        "shell_list",
        {},
        "owner:internal",
        allow,
        undefined,
        undefined,
        bind,
      );
      assert(validated.every((check) => check()));
      const id = successful[0].session_id;
      await manager.execute(
        "shell_close",
        { session_id: id },
        "owner:internal",
        allow,
      );
      assert(!validated.at(-1)!());
      assertEquals(validated.slice(0, 4).filter((check) => !check()).length, 1);
      const pending = manager.execute(
        "shell_open",
        { command: "read value", mode: "interactive" },
        "different",
        allow,
      );
      await manager.close();
      assertMatch(await pending, /^Error:/);
      assertMatch(await open(), /^Error:/);
      assert(validated.every((check) => !check()));
    } finally {
      await manager.close();
    }
  },
});
Deno.test({
  name:
    "an aborted terminal startup and revoked result source cannot disclose a session",
  ignore: Deno.build.os !== "linux",
  async fn() {
    const manager = createTerminalSessions();
    const controller = new AbortController();
    try {
      const pending = manager.execute(
        "shell_open",
        { command: "read value", mode: "interactive" },
        "starting",
        allow,
        controller.signal,
      );
      controller.abort();
      assertMatch(await pending, /^Error:/);
      assertEquals(
        JSON.parse(await manager.execute("shell_list", {}, "starting", allow))
          .sessions,
        [],
      );
      let granted = true;
      const checks: (() => boolean)[] = [];
      const owner = () => granted;
      const opened = JSON.parse(
        await manager.execute(
          "shell_open",
          {
            command: "printf 'classified'; read value",
            mode: "interactive",
            prompt_regex: "classified",
          },
          "scoped",
          owner,
        ),
      );
      await manager.execute(
        "shell_read",
        { session_id: opened.session_id },
        "scoped",
        allow,
        undefined,
        undefined,
        (check) => checks.push(check),
      );
      assert(checks[0]());
      granted = false;
      assert(!checks[0]());
    } finally {
      await manager.close();
    }
  },
});

Deno.test({
  name:
    "queued terminal input rechecks its own authority immediately before writing",
  ignore: Deno.build.os !== "linux",
  async fn() {
    const manager = createTerminalSessions();
    try {
      const opened = JSON.parse(
        await manager.execute(
          "shell_open",
          {
            command:
              "printf 'ready>'; read first; sleep 0.1; printf 'next>'; read second; printf 'chosen:%s' \"$second\"",
            mode: "interactive",
            prompt_regex: "ready>$",
          },
          "scope",
          allow,
        ),
      );
      const send = (
        text: string,
        check: () => boolean,
        parameters: Record<string, unknown>,
      ) =>
        manager.execute(
          "shell_send",
          { session_id: opened.session_id, text, submit: true, ...parameters },
          "scope",
          check,
        );
      const first = send("first", allow, {
        prompt_regex: "next>$",
        timeout_ms: 5000,
      });
      let accepted = true;
      const pending = send("REVOKED", () => accepted, { wait: false });
      accepted = false;
      assertEquals(JSON.parse(await first).done_by, "prompt");
      assertMatch(await pending, /^Error:/);
      assertEquals(
        JSON.parse(await send("approved", allow, { timeout_ms: 5000 })).done_by,
        "exited",
      );
      const page = JSON.parse(
        await manager.execute(
          "shell_read",
          { session_id: opened.session_id, drain: true },
          "scope",
          allow,
        ),
      );
      assert(page.output.includes("chosen:approved"));
      assert(!page.output.includes("REVOKED"));
    } finally {
      await manager.close();
    }
  },
});

Deno.test({
  name: "terminal send deadline includes time queued behind a prior command",
  ignore: Deno.build.os !== "linux",
  async fn() {
    const manager = createTerminalSessions();
    try {
      const { session_id } = JSON.parse(
        await manager.execute(
          "shell_open",
          {
            command:
              "printf 'start>'; read a; sleep 0.2; printf 'next>'; read b; printf 'chosen:%s' \"$b\"",
            mode: "interactive",
            prompt_regex: "start>$",
          },
          "deadline",
          allow,
        ),
      );
      const send = (text: string, args: Record<string, unknown>) =>
        manager.execute(
          "shell_send",
          { session_id, text, submit: true, ...args },
          "deadline",
          allow,
        );
      const first = send("one", { prompt_regex: "next>$" });
      assertMatch(
        await send("LATE", { timeout_ms: 15, wait: false }),
        /^Error: Terminal input timed out/,
      );
      assertEquals(JSON.parse(await first).done_by, "prompt");
      assertEquals(JSON.parse(await send("two", {})).done_by, "exited");
      const page = JSON.parse(
        await manager.execute(
          "shell_read",
          { session_id, drain: true },
          "deadline",
          allow,
        ),
      );
      assert(page.output.includes("chosen:two"));
      assert(!page.output.includes("LATE"));
    } finally {
      await manager.close();
    }
  },
});

Deno.test({
  name:
    "terminal output limit retains bounded results and reports the stop reason to the owner",
  ignore: Deno.build.os !== "linux",
  async fn() {
    const manager = createTerminalSessions();
    const notes: TerminalNotice[] = [];
    try {
      const { session_id } = JSON.parse(
        await manager.execute(
          "shell_open",
          {
            command: "head -c 8400000 /dev/zero",
            mode: "monitor",
            watch: ["NEVER-HIT"],
          },
          "limited",
          allow,
          undefined,
          (e) => notes.push(e),
        ),
      );
      const deadline = performance.now() + 20000;
      while (!notes.some((n) => n.kind === "exit")) {
        assert(performance.now() < deadline);
        await new Promise((r) => setTimeout(r, 40));
      }
      assertEquals(notes.at(-1)?.stop_reason, "output");
      const page = JSON.parse(
        await manager.execute(
          "shell_read",
          { session_id, max_bytes: 8 },
          "limited",
          allow,
        ),
      );
      assertEquals(page.stop_reason, "output");
      assertEquals(page.omitted, true);
      assertEquals(page.output.length, 8);
    } finally {
      await manager.close();
    }
  },
});

Deno.test({
  name:
    "uncommitted opens are discarded after POST veto or revocation without reopening owner authority",
  ignore: Deno.build.os !== "linux",
  async fn() {
    const manager = createTerminalSessions();
    const controller = new AbortController();
    let allowed = true;
    try {
      const unpublished = await manager.execute(
        "shell_open",
        { command: "read value" },
        "owner",
        allow,
        controller.signal,
        undefined,
        () => controller.abort(),
      );
      assertMatch(unpublished, /^Error:/);
      assertEquals(
        JSON.parse(await manager.execute("shell_list", {}, "owner", allow))
          .sessions,
        [],
      );
      const { session_id } = JSON.parse(
        await manager.execute(
          "shell_open",
          { command: "read value" },
          "owner",
          () => allowed,
        ),
      );
      await manager.discardUnpublished(session_id, "wrong-owner");
      assertEquals(
        JSON.parse(await manager.execute("shell_list", {}, "owner", allow))
          .sessions.length,
        1,
      );
      allowed = false;
      await manager.discardUnpublished(session_id, "owner");
      allowed = true;
      assertMatch(
        await manager.execute("shell_read", { session_id }, "owner", allow),
        /^Error:/,
      );
      const errors = await manager.execute(
        "shell_open",
        { command: "read value" },
        "owner",
        allow,
        undefined,
        undefined,
        () => {
          throw new Error("private-host-diagnostic");
        },
      );
      assert(!errors.includes("private-host-diagnostic"));
      assertEquals(
        JSON.parse(await manager.execute("shell_list", {}, "owner", allow))
          .sessions,
        [],
      );
    } finally {
      await manager.close();
    }
  },
});

Deno.test({
  name:
    "a terminal stream read advances its cursor only on the exact currently authorized POST result",
  ignore: Deno.build.os !== "linux",
  async fn() {
    const manager = createTerminalSessions();
    try {
      let sourceAllowed = true;
      const { session_id } = JSON.parse(
        await manager.execute(
          "shell_open",
          { command: "printf abcdef", mode: "interactive" },
          "post",
          () => sourceAllowed,
        ),
      );
      const stage = async (since?: number, current: () => boolean = allow) => {
        let commit: ((text: string) => Promise<void>) | undefined;
        const output = await manager.execute(
          "shell_read",
          {
            session_id,
            max_bytes: 1,
            ...(since !== undefined && { since_cursor: since }),
          },
          "post",
          current,
          undefined,
          undefined,
          undefined,
          (callback) => {
            commit = callback;
          },
        );
        assert(commit);
        return { output, commit };
      };
      const denied = await stage();
      assertEquals(JSON.parse(denied.output).output, "a");
      const redacted = await stage();
      await redacted.commit("redacted");
      const first = await stage();
      assertEquals(first.output, denied.output);
      const fourth = await stage(3);
      await fourth.commit(fourth.output);
      await first.commit(first.output);
      let authorized = true;
      const after = await stage(undefined, () => authorized);
      assertEquals(JSON.parse(after.output).output, "e");
      authorized = false;
      await after.commit(after.output);
      const reread = await stage();
      assertEquals(reread.output, after.output);
      sourceAllowed = false;
      await reread.commit(reread.output);
      sourceAllowed = true;
      const restored = await stage();
      assertEquals(restored.output, reread.output);
      await restored.commit(restored.output);
      assertEquals(JSON.parse((await stage()).output).output, "f");
    } finally {
      await manager.close();
    }
  },
});
