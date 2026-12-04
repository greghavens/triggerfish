import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import {
  startTerminal,
  terminalOutputLimit,
} from "../../src/exec/terminal_transport.ts";

const linux = Deno.build.os === "linux" &&
  ["x86_64", "aarch64"].includes(Deno.build.arch);
const encode = (s: string) => new TextEncoder().encode(s);

Deno.test({
  name:
    "isolated terminal has a real controlling PTY, size and canonical editing",
  ignore: !linux,
  async fn() {
    const t = await startTerminal(
      'test -t 0 && test -t 1 && test -t 2 && tty && stty size && echo READY; IFS= read -r line; printf "GOT:<%s>\\n" "$line"; exit 7',
      36,
      91,
    );
    const reader = t.output.getReader();
    const decoder = new TextDecoder();
    try {
      let output = "";
      while (!output.includes("READY\r\n")) {
        const next = await reader.read();
        assert(!next.done);
        output += decoder.decode(next.value, { stream: true });
      }
      await t.write(encode("abcX\x7f!\r"));
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        output += decoder.decode(next.value, { stream: true });
      }
      output += decoder.decode();
      assertStringIncludes(output, "/dev/pts/");
      assertStringIncludes(output, "36 91\r\nREADY\r\n");
      assertStringIncludes(output, "GOT:<abc!>\r\n");
      assertEquals(await t.status, 7);
      assertEquals(t.stopReason(), undefined);
    } finally {
      await t.close();
      reader.releaseLock();
    }
  },
});

Deno.test({
  name: "terminal control-C reaches the foreground process group",
  ignore: !linux,
  async fn() {
    const t = await startTerminal(
      "trap 'echo interrupted; exit 42' INT; echo ready; while :; do :; done",
      24,
      80,
    );
    const reader = t.output.getReader();
    try {
      let out = "";
      while (!out.includes("ready\r\n")) {
        const next = await reader.read();
        assert(!next.done);
        out += new TextDecoder().decode(next.value);
      }
      await t.write(Uint8Array.of(3));
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        out += new TextDecoder().decode(next.value);
      }
      assertStringIncludes(out, "interrupted");
      assertEquals(await t.status, 42);
    } finally {
      await t.close();
      reader.releaseLock();
    }
  },
});

Deno.test({
  name:
    "terminal isolates files, environment, devices, namespaced networking and resource limits",
  ignore: !linux,
  async fn() {
    const hostFile = await Deno.makeTempFile({ dir: "/tmp" });
    const nonce = crypto.randomUUID().replaceAll("-", "");
    const hostEnv = "TF_TEST_PTY_" + nonce;
    Deno.env.set(hostEnv, nonce);
    try {
      const py = [
        "import os,resource,signal",
        "assert os.getuid() == os.getgid() == 65534",
        "assert len(os.sched_getaffinity(0)) == 1",
        "try: bytes(70*1024*1024)",
        "except MemoryError: pass",
        "else: raise ValueError('unbounded allocation')",
        "signal.signal(signal.SIGXFSZ,signal.SIG_IGN)",
        "fd = os.open('/tmp/size-check',os.O_CREAT|os.O_RDWR,0o600)",
        "try: os.ftruncate(fd,9*1024*1024)",
        "except OSError as e: assert e.errno == 27",
        "else: raise ValueError('unbounded file size')",
        "os.close(fd)",
        "assert os.uname().nodename == 'terminal'",
        "assert resource.getrlimit(resource.RLIMIT_NPROC) == (16,16)",
        "assert resource.getrlimit(resource.RLIMIT_FSIZE) == (8388608,8388608)",
        "assert resource.getrlimit(resource.RLIMIT_AS) == (67108864,67108864)",
        "assert os.statvfs('/tmp').f_blocks * os.statvfs('/tmp').f_bsize == 16777216",
        "assert os.statvfs('/dev/shm').f_blocks * os.statvfs('/dev/shm').f_bsize == 4194304",
        "assert os.environ.get('TERM') == 'xterm-256color'",
        "assert '" + hostEnv + "' not in os.environ",
        "assert not os.access('/dev', os.W_OK)",
        "assert not os.access('/usr/bin', os.W_OK)",
        "if hasattr(os, 'unshare'):",
        " try: os.unshare(0x10000000)",
        " except PermissionError: pass",
        " else: raise ValueError('nested namespace')",
      ].join("\n");
      const command = `set -e
for p in /proc /etc /run /sys /home /var /usr/local ${hostFile}; do test ! -e "$p"; done
/usr/bin/python3 -I -S -c "${py}"
if test -x /usr/bin/bash; then
    failure=$(/usr/bin/bash -c 'exec 3<>/dev/tcp/127.0.0.1/1' 2>&1) && exit 15
    case "$failure" in *"Operation not permitted"*) ;; *) exit 16 ;; esac
fi
echo private > /tmp/${nonce}
ls -l /tmp
echo protected`;
      const t = await startTerminal(command, 24, 80);
      try {
        const output = await new Response(t.output).text();
        assertEquals(await t.status, 0, output);
        assertStringIncludes(output, "protected");
        assert(!output.includes("Operation not permitted"), output);
      } finally {
        await t.close();
      }
      const second = await startTerminal("test ! -e /tmp/" + nonce, 24, 80);
      try {
        await new Response(second.output).arrayBuffer();
        assertEquals(await second.status, 0);
      } finally {
        await second.close();
      }
    } finally {
      Deno.env.delete(hostEnv);
      await Deno.remove(hostFile);
    }
  },
});

Deno.test({
  name: "a system Vim installation edits a private file inside the PTY",
  ignore: !linux,
  async fn() {
    try {
      await Deno.stat("/usr/bin/vim");
    } catch (err) {
      if (err instanceof Deno.errors.NotFound) return;
      throw err;
    }
    const t = await startTerminal(
      "vim -Nu NONE -n -es -c 'call setline(1, \"edited in tty\")' -c wq /tmp/note && cat /tmp/note",
      24,
      80,
    );
    try {
      const output = await new Response(t.output).text();
      assertEquals(await t.status, 0, output);
      assertStringIncludes(output, "edited in tty");
    } finally {
      await t.close();
    }
  },
});

async function descendantProcesses() {
  const pending = [Deno.pid];
  const result: number[] = [];
  while (pending.length > 0) {
    const pid = pending.pop()!;
    try {
      // Deno's child can belong to a runtime thread different from the main thread.
      for await (const thread of Deno.readDir(`/proc/${pid}/task`)) {
        const ids = await Deno.readTextFile(
          `/proc/${pid}/task/${thread.name}/children`,
        );
        for (
          const child of ids.trim().split(/\s+/).filter(Boolean).map(Number)
        ) {
          if (result.includes(child)) continue;
          pending.push(child);
          result.push(child);
        }
      }
    } catch (err) {
      if (!(err instanceof Deno.errors.NotFound)) throw err;
    }
  }
  return result;
}

async function markedChild(marker: string) {
  for (const pid of await descendantProcesses()) {
    try {
      const argv = (await Deno.readTextFile(`/proc/${pid}/cmdline`)).split(
        "\0",
      );
      if (argv.includes(marker)) return pid;
    } catch (err) {
      if (!(err instanceof Deno.errors.NotFound)) throw err;
    }
  }
  throw new Error("Sandbox child marker missing");
}

async function assertChildExited(pid: number) {
  let alive = true;
  for (let i = 0; i < 100 && alive; i++) {
    try {
      const stat = await Deno.readTextFile(`/proc/${pid}/stat`);
      alive = !stat.includes(") Z ");
    } catch (err) {
      // A PID can exit between opening its proc entry and reading it.
      const exited = err instanceof Deno.errors.NotFound ||
        (err instanceof Error && err.message.includes("(os error 3)"));
      if (!exited) throw err;
      alive = false;
    }
    if (alive) await new Promise((r) => setTimeout(r, 20));
  }
  assert(!alive, "Terminal descendant survived");
}

Deno.test({
  name:
    "closing or exiting the terminal destroys descendants holding its slave",
  ignore: !linux,
  async fn() {
    for (const close of [true, false]) {
      const marker = "tf-pty-" + crypto.randomUUID();
      const t = await startTerminal(
        `sh -c 'trap "" HUP TERM; echo started; while :; do sleep 8; done' ${marker} & read answer; exit 13`,
        24,
        80,
      );
      const reader = t.output.getReader();
      try {
        const first = await reader.read();
        assertStringIncludes(new TextDecoder().decode(first.value), "started");
        const pid = await markedChild(marker);
        for (const ns of ["user", "net", "pid", "ipc", "mnt", "uts"]) {
          const host = await Deno.readLink("/proc/self/ns/" + ns);
          const guest = await Deno.readLink(`/proc/${pid}/ns/${ns}`);
          assert(host !== guest, ns + " namespace shared");
        }
        if (close) await Promise.all([t.close(), t.close()]);
        else await t.write(encode("finish\r"));
        assertEquals(await t.status, close ? 137 : 13);
        await assertChildExited(pid);
      } finally {
        await t.close();
        await reader.cancel();
      }
    }
  },
});

Deno.test({
  name:
    "terminal fails closed on revoked startup, invalid sizes, and output exhaustion",
  ignore: !linux,
  async fn() {
    let calls = 0;
    await assertRejects(
      () => startTerminal("echo revoked", 24, 80, () => ++calls < 3),
      Error,
      "unavailable",
    );
    assertEquals(calls, 3);
    await assertRejects(() => startTerminal("", 513, 80), Error, "unavailable");
    const t = await startTerminal(
      `head -c ${terminalOutputLimit + 8192} /dev/zero`,
      24,
      80,
    );
    try {
      await assertRejects(
        () => t.write(new Uint8Array(65537)),
        Error,
        "unavailable",
      );
      const data = await new Response(t.output).arrayBuffer();
      assert(data.byteLength <= terminalOutputLimit);
      assertEquals(await t.status, 125);
      assertEquals(t.stopReason(), "output");
    } finally {
      await t.close();
    }
  },
});

Deno.test({
  name: "terminal survives a 31 second idle interval with its parent alive",
  ignore: !linux,
  async fn() {
    const t = await startTerminal("read value; printf '%s' \"$value\"", 24, 80);
    try {
      await new Promise((resolve) => setTimeout(resolve, 31_000));
      await t.write(encode("awake\r"));
      const output = await new Response(t.output).text();
      assertStringIncludes(output, "awake\r\nawake");
      assertEquals(await t.status, 0);
    } finally {
      await t.close();
    }
  },
});

Deno.test({
  name: "host-inherited file descriptors stop at the sandbox boundary",
  ignore: !linux,
  async fn() {
    const transport =
      new URL("../../src/exec/terminal_transport.ts", import.meta.url).href;
    const guest =
      "python3 -I -S -c 'import os; open_fds = []\nfor fd in range(3,48):\n try: os.fstat(fd)\n except OSError: continue\n open_fds.append(fd)\nassert not open_fds,open_fds\nprint(\"isolated descriptors\")'";
    const probe = `import { startTerminal } from ${JSON.stringify(transport)};
      await Deno.stat("/proc/self/fd/42");
      const t = await startTerminal(${JSON.stringify(guest)},24,80);
      try { console.log(await new Response(t.output).text()); Deno.exitCode = await t.status; }
      finally { await t.close(); }`;
    const host = [
      "import os,sys",
      "fd = os.open('/dev/null',os.O_RDONLY)",
      "os.dup2(fd,42,inheritable=True)",
      "os.execv(sys.argv[1],sys.argv[1:])",
    ].join("\n");
    const result = await new Deno.Command("/usr/bin/python3", {
      args: [
        "-I",
        "-S",
        "-c",
        host,
        Deno.execPath(),
        "eval",
        "--config",
        new URL("../../deno.json", import.meta.url).pathname,
        probe,
      ],
    }).output();
    assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
    assertStringIncludes(
      new TextDecoder().decode(result.stdout),
      "isolated descriptors",
    );
  },
});

Deno.test({
  name:
    "losing the host owner process tears down detached terminal descendants",
  ignore: !linux,
  async fn() {
    const marker = "tf-orphan-" + crypto.randomUUID();
    const transport =
      new URL("../../src/exec/terminal_transport.ts", import.meta.url).href;
    const cmd =
      `sh -c 'trap "" HUP TERM; echo probe; while :; do sleep 9; done' ${marker} & wait`;
    const driver = `import { startTerminal } from ${JSON.stringify(transport)};
        const t = await startTerminal(${JSON.stringify(cmd)}, 24,80);
        const reader = t.output.getReader();
        if(!(await reader.read()).done) console.log("ready");
        await t.status;`;
    const parent = new Deno.Command(Deno.execPath(), {
      args: [
        "eval",
        "--config",
        new URL("../../deno.json", import.meta.url).pathname,
        driver,
      ],
      stdout: "piped",
      stderr: "null",
    }).spawn();
    const stream = parent.stdout.getReader();
    try {
      assertStringIncludes(
        new TextDecoder().decode((await stream.read()).value),
        "ready",
      );
      const pid = await markedChild(marker);
      parent.kill("SIGKILL");
      await parent.status;
      await assertChildExited(pid);
    } finally {
      try {
        parent.kill("SIGKILL");
      } catch { /* Process already exited. */ }
      await parent.status;
      await stream.cancel();
    }
  },
});

Deno.test({
  name: "a shell may exit 125 without forging a supervisor stop reason",
  ignore: !linux,
  async fn() {
    const t = await startTerminal(
      "kill -INT 1; echo completed; exit 125",
      24,
      80,
    );
    try {
      assertStringIncludes(await new Response(t.output).text(), "completed");
      assertEquals(await t.status, 125);
      assertEquals(t.stopReason(), undefined);
    } finally {
      await t.close();
    }
  },
});
