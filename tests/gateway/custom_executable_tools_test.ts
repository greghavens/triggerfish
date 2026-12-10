import { assertEquals, assertStringIncludes } from "@std/assert";
import { createCustomToolBindings } from "../../src/gateway/custom_tool_bindings.ts";
import { initLogger, shutdownLogger } from "../../src/core/logger/mod.ts";
import { setToolEgressProxyUrl } from "../../src/core/security/tool_egress_proxy.ts";

const owner = { isCurrentInteractiveOwner: () => true };

Deno.test("executable custom tools are defined, run, and removed by the owner", async () => {
  const dir = await Deno.makeTempDir({ mode: 0o700 });
  try {
    const bindings = createCustomToolBindings(dir);
    const define = await bindings.manage({
      action: "define",
      name: "custom_echo",
      kind: "command",
      command: "/bin/echo",
      args: ["hello"],
      description: "Echo the input.",
    }, owner);
    assertStringIncludes(define, "custom_echo");

    const run = JSON.parse(
      await bindings.manage({
        action: "run",
        name: "custom_echo",
        input: { args: [] },
      }, owner),
    );
    assertEquals(run.exitCode, 0);
    assertStringIncludes(run.stdout, "hello");

    const script = await bindings.manage({
      action: "define",
      name: "custom_python",
      kind: "script",
      language: "python",
      source: "import os;print('script-ok')",
      description: "Python echo.",
    }, owner);
    assertStringIncludes(script, "custom_python");
    const scriptRun = JSON.parse(
      await bindings.manage({
        action: "run",
        name: "custom_python",
        input: {},
      }, owner),
    );
    assertEquals(scriptRun.exitCode, 0);
    assertStringIncludes(scriptRun.stdout, "script-ok");

    assertEquals(
      JSON.parse(
        await bindings.manage({
          action: "remove",
          name: "custom_echo",
        }, owner),
      ).removed,
      true,
    );
    assertStringIncludes(
      await bindings.manage({
        action: "run",
        name: "custom_echo",
        input: {},
      }, owner),
      "not defined",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

const fakeSecrets = {
  OPENAI_API_KEY: "sk-fake-custom-tool-env-test",
  ANTHROPIC_API_KEY: "sk-ant-fake-custom-tool-env-test",
  TRIGGERFISH_FAKE_SECRET_TOKEN: "fake-secret-value",
};

async function withFakeSecretEnv(action: () => Promise<void>) {
  const previous = Object.fromEntries(
    Object.keys(fakeSecrets).map((key) => [key, Deno.env.get(key)]),
  );
  for (const [key, value] of Object.entries(fakeSecrets)) {
    Deno.env.set(key, value);
  }
  try {
    await action();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
  }
}

async function runEnvScript(
  language: "python" | "javascript",
  source: string,
): Promise<{ readonly dir: string; readonly report: Record<string, unknown> }> {
  const dir = await Deno.makeTempDir();
  const bindings = createCustomToolBindings(dir);
  await bindings.manage({
    action: "define",
    name: "custom_env_probe",
    kind: "script",
    language,
    source,
    description: "Print the script environment.",
  }, owner);
  const run = JSON.parse(
    await bindings.manage({
      action: "run",
      name: "custom_env_probe",
      input: { args: { word: "probe" } },
    }, owner),
  );
  assertEquals(run.exitCode, 0, run.stderr);
  return { dir, report: JSON.parse(run.stdout) };
}

function assertSanitizedReport(dir: string, report: Record<string, unknown>) {
  const env = report.env as Record<string, string>;
  for (const key of Object.keys(fakeSecrets)) {
    assertEquals(key in env, false, `${key} leaked into the script`);
  }
  for (const value of Object.values(fakeSecrets)) {
    assertEquals(Object.values(env).includes(value), false);
  }
  assertEquals(JSON.parse(env.CUSTOM_TOOL_INPUT), { word: "probe" });
  assertEquals(typeof env.PATH, "string");
  const home = Deno.realPathSync(`${dir}/custom-tool-home`);
  assertEquals(env.HOME, `${dir}/custom-tool-home`);
  assertEquals(Deno.realPathSync(report.cwd as string), home);
}

Deno.test("python custom tool scripts receive a sanitized environment", async () => {
  await withFakeSecretEnv(async () => {
    const { dir, report } = await runEnvScript(
      "python",
      "import json\nprint(json.dumps({'env': dict(os.environ), 'cwd': os.getcwd()}))",
    );
    try {
      assertSanitizedReport(dir, report);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
});

function nodeAvailable(): boolean {
  try {
    return new Deno.Command("node", { args: ["--version"] }).outputSync()
      .success;
  } catch {
    return false;
  }
}

Deno.test({
  name: "javascript custom tool scripts receive a sanitized environment",
  ignore: !nodeAvailable(),
  fn: async () => {
    await withFakeSecretEnv(async () => {
      const { dir, report } = await runEnvScript(
        "javascript",
        "console.log(JSON.stringify({ env: process.env, cwd: process.cwd() }))",
      );
      try {
        assertSanitizedReport(dir, report);
      } finally {
        await Deno.remove(dir, { recursive: true });
      }
    });
  },
});

const pythonEnvReport =
  "import json\nprint(json.dumps({'env': dict(os.environ), 'cwd': os.getcwd()}))";
const egressUrl = "socks5h://127.0.0.2:9999";

/** Run with gateway env overrides, restoring the previous values. */
async function withGatewayEnv(
  vars: Record<string, string>,
  action: () => Promise<void>,
) {
  const previous = Object.fromEntries(
    Object.keys(vars).map((key) => [key, Deno.env.get(key)]),
  );
  for (const [key, value] of Object.entries(vars)) Deno.env.set(key, value);
  try {
    await action();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
  }
}

/** Capture logger output (all levels) for the duration of the action. */
async function captureLogs(action: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  initLogger({
    level: "TRACE",
    console: false,
    fileWriter: {
      write: (line) => Promise.resolve(void lines.push(line)),
      close: () => Promise.resolve(),
    },
  });
  try {
    await action();
  } finally {
    initLogger({ level: "INFO" });
    await shutdownLogger();
  }
  return lines;
}

/**
 * Stub `ip` for the netns seal. The seal-availability probe (tfprobe*)
 * always succeeds, so the per-process probe cache is true whichever
 * egress test runs first. With TF_TEST_IP_REFUSE_SEAL set in the gateway
 * env, every other call fails and the seal falls back to a direct spawn.
 */
const stubIp = `#!/bin/sh
case "$*" in *tfprobe*) exit 0 ;; esac
[ -n "$TF_TEST_IP_REFUSE_SEAL" ] && exit 1
exit 0
`;

async function withEgressProxy(
  options: { readonly refuseSeal: boolean },
  action: () => Promise<void>,
) {
  const bin = await Deno.makeTempDir();
  await Deno.writeTextFile(`${bin}/ip`, stubIp, { mode: 0o755 });
  const vars: Record<string, string> = {
    PATH: `${bin}:${Deno.env.get("PATH") ?? "/usr/bin:/bin"}`,
    ...(options.refuseSeal && { TF_TEST_IP_REFUSE_SEAL: "1" }),
  };
  try {
    await withGatewayEnv(vars, async () => {
      setToolEgressProxyUrl(egressUrl);
      try {
        await action();
      } finally {
        setToolEgressProxyUrl(undefined);
      }
    });
  } finally {
    await Deno.remove(bin, { recursive: true });
  }
}

function assertProxyEnv(env: Record<string, string>) {
  assertEquals(env.HTTP_PROXY, egressUrl);
  assertEquals(env.HTTPS_PROXY, egressUrl);
  assertEquals(env.ALL_PROXY, egressUrl);
  assertEquals(env.NO_PROXY, "localhost,127.0.0.1");
}

Deno.test("egress-proxied unsealed scripts get proxy vars and no secrets", async () => {
  await withFakeSecretEnv(async () => {
    await withEgressProxy({ refuseSeal: true }, async () => {
      const { dir, report } = await runEnvScript("python", pythonEnvReport);
      try {
        assertSanitizedReport(dir, report);
        const env = report.env as Record<string, string>;
        assertProxyEnv(env);
        assertEquals("TF_SEAL_DEV" in env, false, "expected a direct spawn");
      } finally {
        await Deno.remove(dir, { recursive: true });
      }
    });
  });
});

function userNamespacesAvailable(flags: readonly string[]): boolean {
  try {
    return new Deno.Command("unshare", { args: [...flags, "true"] })
      .outputSync().success;
  } catch {
    return false;
  }
}

Deno.test({
  name: "netns-sealed scripts get proxy vars and no secrets",
  ignore: !userNamespacesAvailable(["-U", "-n", "-m", "--map-root-user"]),
  fn: async () => {
    await withFakeSecretEnv(async () => {
      await withEgressProxy({ refuseSeal: false }, async () => {
        const { dir, report } = await runEnvScript("python", pythonEnvReport);
        try {
          assertSanitizedReport(dir, report);
          const env = report.env as Record<string, string>;
          assertProxyEnv(env);
          assertEquals(typeof env.TF_SEAL_DEV, "string", "expected a seal");
        } finally {
          await Deno.remove(dir, { recursive: true });
        }
      });
    });
  },
});

const markerScript = (marker: string) =>
  `open(${JSON.stringify(marker)}, 'w').write('ran')`;

/** Define and run a marker-writing python script against a prepared home. */
async function runAgainstHome(
  prepare: (home: string) => Promise<void>,
): Promise<{ readonly result: string; readonly ran: boolean; logs: string[] }> {
  const dir = await Deno.makeTempDir();
  const outside = await Deno.makeTempDir();
  const marker = `${outside}/marker`;
  try {
    await prepare(`${dir}/custom-tool-home`);
    const bindings = createCustomToolBindings(dir);
    await bindings.manage({
      action: "define",
      name: "custom_marker",
      kind: "script",
      language: "python",
      source: markerScript(marker),
      description: "Write a marker file.",
    }, owner);
    let result = "";
    const logs = await captureLogs(async () => {
      result = await bindings.manage({
        action: "run",
        name: "custom_marker",
        input: {},
      }, owner);
    });
    const ran = await Deno.stat(marker).then(() => true, () => false);
    return { result, ran, logs };
  } finally {
    await Deno.remove(dir, { recursive: true });
    await Deno.remove(outside, { recursive: true });
  }
}

function assertHomeRejected(
  outcome: { readonly result: string; readonly ran: boolean; logs: string[] },
  expected: Record<string, unknown>,
) {
  assertEquals(outcome.result, "Error: The executable tool failed.");
  assertEquals(outcome.ran, false, "script ran despite an unsafe home");
  const warn = outcome.logs.find((line) =>
    line.includes("[WARN]") && line.includes("script home rejected")
  );
  if (!warn) throw new Error("Custom tool home rejection was not logged");
  const fields = JSON.parse(warn.slice(warn.indexOf("{")));
  for (const [key, value] of Object.entries(expected)) {
    assertEquals(fields[key], value, `rejection log field ${key}`);
  }
  assertEquals(
    outcome.logs.some((line) =>
      line.includes("[ERROR]") && line.includes("runCustomExecutableTool")
    ),
    true,
    "run failure was not logged",
  );
}

Deno.test("a symlinked script home is rejected before the script runs", async () => {
  const target = await Deno.makeTempDir();
  try {
    const outcome = await runAgainstHome((home) => Deno.symlink(target, home));
    assertHomeRejected(outcome, { isDirectory: false, isSymlink: true });
  } finally {
    await Deno.remove(target, { recursive: true });
  }
});

Deno.test("a group/world-accessible script home is rejected", async () => {
  for (const mode of [0o755, 0o750, 0o705]) {
    const outcome = await runAgainstHome(async (home) => {
      await Deno.mkdir(home);
      await Deno.chmod(home, mode);
    });
    assertHomeRejected(outcome, {
      isDirectory: true,
      isSymlink: false,
      mode: mode.toString(8),
    });
  }
});

const foreignOwnerProbe = `
import { createCustomToolBindings } from ${
  JSON.stringify(
    new URL("../../src/gateway/custom_tool_bindings.ts", import.meta.url).href,
  )
};
const [dir, marker] = Deno.args;
const home = dir + "/custom-tool-home";
await Deno.mkdir(home, { mode: 0o700 });
await Deno.chown(home, 1, null);
const owner = { isCurrentInteractiveOwner: () => true };
const bindings = createCustomToolBindings(dir);
try {
  await bindings.manage({ action: "define", name: "custom_marker",
    kind: "script", language: "python",
    source: "open(" + JSON.stringify(marker) + ", 'w').write('ran')",
    description: "Write a marker file." }, owner);
  const result = await bindings.manage(
    { action: "run", name: "custom_marker", input: {} }, owner);
  Deno.stdout.writeSync(new TextEncoder().encode("RESULT " + result + "\\n"));
} finally {
  await Deno.remove(home, { recursive: true });
}
`;

Deno.test({
  name: "a script home owned by another uid is rejected",
  ignore: !userNamespacesAvailable(["-U", "--map-root-user", "--map-auto"]),
  fn: async () => {
    const work = await Deno.makeTempDir();
    try {
      const dir = `${work}/base`;
      await Deno.mkdir(dir, { mode: 0o700 });
      await Deno.writeTextFile(`${work}/probe.ts`, foreignOwnerProbe);
      const config = new URL("../../deno.json", import.meta.url).pathname;
      const output = await new Deno.Command("unshare", {
        args: [
          "-U",
          "--map-root-user",
          "--map-auto",
          Deno.execPath(),
          "run",
          "-A",
          "--no-check",
          "--config",
          config,
          `${work}/probe.ts`,
          dir,
          `${work}/marker`,
        ],
        stdout: "piped",
        stderr: "piped",
      }).output();
      const stdout = new TextDecoder().decode(output.stdout);
      const stderr = new TextDecoder().decode(output.stderr);
      assertEquals(output.success, true, stderr);
      assertStringIncludes(stdout, "RESULT Error: The executable tool failed.");
      assertStringIncludes(stderr, '"ownerUid":1');
      assertEquals(
        await Deno.stat(`${work}/marker`).then(() => true, () => false),
        false,
        "script ran despite a foreign-owned home",
      );
    } finally {
      await Deno.remove(work, { recursive: true });
    }
  },
});
