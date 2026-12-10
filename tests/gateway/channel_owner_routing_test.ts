/**
 * Gateway-side owner trust through ChatSession.handleChannelMessage.
 *
 * Proves, per messaging channel, that owner trust is decided by the gateway
 * from the channel's registered owner identity — not by the adapter's
 * `isOwner` flag:
 *  - the configured owner still gets owner trust (owner-only tools, gates bypassed)
 *  - an adapter claiming owner for a non-owner sender is NOT believed: the
 *    message goes through rate limiting + access control and the turn never
 *    sees or executes owner-only tools (custom_tool_manage, plugin_install)
 *  - Signal stays non-owner for every sender (no owner identity registered)
 */
import { assert, assertEquals } from "@std/assert";
import { createChatSession } from "../../src/gateway/chat.ts";
import type {
  ChannelAdapter,
  ChannelMessage,
  ChannelStatus,
  MessageHandler,
} from "../../src/channels/types.ts";
import type { ClassificationLevel } from "../../src/core/types/classification.ts";
import type { ToolDefinition } from "../../src/core/types/tool.ts";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import type { LlmProvider } from "../../src/agent/llm.ts";
import { createPolicyEngine } from "../../src/core/policy/engine.ts";
import { createHookRunner } from "../../src/core/policy/hooks/hooks.ts";
import { createSession } from "../../src/core/types/session.ts";
import type { ChannelId, UserId } from "../../src/core/types/session.ts";

const OWNER_ONLY_PROBES = ["custom_tool_manage", "plugin_install"] as const;

/** Per-channel owner identity, in the exact senderId form each adapter emits. */
interface ChannelCase {
  readonly channelType: string;
  readonly channelName: string;
  readonly ownerSenderId: string;
  readonly strangerSenderId: string;
  readonly sessionId: string;
}

const CHANNEL_CASES: readonly ChannelCase[] = [
  {
    channelType: "telegram",
    channelName: "Telegram",
    ownerSenderId: "123456789",
    strangerSenderId: "987654321",
    sessionId: "telegram-123456789",
  },
  {
    channelType: "discord",
    channelName: "Discord",
    ownerSenderId: "112233445566778899",
    strangerSenderId: "998877665544332211",
    sessionId: "discord-55555",
  },
  {
    channelType: "whatsapp",
    channelName: "WhatsApp",
    ownerSenderId: "15551234567",
    strangerSenderId: "15559876543",
    sessionId: "whatsapp-15551234567",
  },
  {
    channelType: "googlechat",
    channelName: "Google Chat",
    ownerSenderId: "owner@example.com",
    strangerSenderId: "attacker@example.com",
    sessionId: "googlechat-spaces%2FAAA",
  },
];

function probeTool(name: string): ToolDefinition {
  return { name, description: `${name} probe`, parameters: {} };
}

interface Harness {
  readonly chatSession: ReturnType<typeof createChatSession>;
  readonly sent: ChannelMessage[];
  /** Tool names offered to the LLM on each completion call. */
  readonly offered: string[][];
  /** Tool names that actually reached the executor. */
  readonly executed: string[];
  readonly adapter: ChannelAdapter;
}

function createAdapter(sent: ChannelMessage[]): ChannelAdapter {
  return {
    classification: "PUBLIC" as ClassificationLevel,
    isOwner: false,
    connect: () => Promise.resolve(),
    disconnect: () => Promise.resolve(),
    send(msg: ChannelMessage): Promise<void> {
      sent.push(msg);
      return Promise.resolve();
    },
    onMessage(_handler: MessageHandler) {},
    status(): ChannelStatus {
      return { connected: true, channelType: "test" };
    },
  };
}

/** Provider-facing tool shape (OpenAI-style function wrapper). */
interface OfferedTool {
  readonly function?: { readonly name?: string };
}

/**
 * LLM that always tries custom_tool_manage first, then answers. Records
 * which tools it was offered so owner-only visibility can be asserted.
 */
function createProbeProvider(offered: string[][]): LlmProvider {
  let call = 0;
  return {
    name: "owner-trust-probe",
    supportsStreaming: false,
    complete(_messages, tools) {
      offered.push(
        (tools as readonly OfferedTool[]).map((t) => t.function?.name ?? ""),
      );
      call++;
      if (call % 2 === 1) {
        return Promise.resolve({
          content: "",
          toolCalls: [{
            function: {
              name: "custom_tool_manage",
              arguments: JSON.stringify({ action: "list" }),
            },
          }],
          usage: { inputTokens: 1, outputTokens: 1 },
        });
      }
      return Promise.resolve({
        content: "probe reply",
        toolCalls: [],
        usage: { inputTokens: 1, outputTokens: 1 },
      });
    },
  };
}

function createHarness(): Harness {
  const sent: ChannelMessage[] = [];
  const offered: string[][] = [];
  const executed: string[] = [];
  const registry = createProviderRegistry();
  registry.register(createProbeProvider(offered));
  registry.setDefault("owner-trust-probe");
  const chatSession = createChatSession({
    hookRunner: createHookRunner(createPolicyEngine()),
    providerRegistry: registry,
    session: createSession({
      userId: "owner" as UserId,
      channelId: "test" as ChannelId,
    }),
    tools: [...OWNER_ONLY_PROBES.map(probeTool), probeTool("probe_public")],
    toolExecutor: (name: string) => {
      executed.push(name);
      return Promise.resolve(`executed ${name}`);
    },
  });
  return { chatSession, sent, offered, executed, adapter: createAdapter(sent) };
}

async function register(
  h: Harness,
  c: ChannelCase,
  opts: {
    readonly ownerSenderId?: string;
    readonly respondToUnclassified?: boolean;
    readonly nonOwnerRateLimit?: { readonly maxRequests: number };
  },
): Promise<void> {
  await h.chatSession.registerChannel(c.channelType, {
    adapter: h.adapter,
    channelName: c.channelName,
    classification: "PUBLIC" as ClassificationLevel,
    respondToUnclassified: opts.respondToUnclassified,
    ownerSenderId: opts.ownerSenderId,
    nonOwnerRateLimit: opts.nonOwnerRateLimit,
  });
}

/** Sanity probe: the turn ran and tool-name extraction works. */
function sawPublicProbe(h: Harness): boolean {
  return h.offered.some((names) => names.includes("probe_public"));
}

function sawOwnerOnlyTool(h: Harness): boolean {
  return h.offered.some((names) =>
    OWNER_ONLY_PROBES.some((probe) => names.includes(probe))
  );
}

for (const c of CHANNEL_CASES) {
  Deno.test(`${c.channelType}: configured owner still gets owner trust`, async () => {
    const h = createHarness();
    await register(h, c, {
      ownerSenderId: c.ownerSenderId,
      respondToUnclassified: false,
    });
    await h.chatSession.handleChannelMessage({
      content: "hello",
      sessionId: c.sessionId,
      senderId: c.ownerSenderId,
      isOwner: true,
    }, c.channelType);
    assert(h.sent.length > 0, "owner must bypass the unclassified gate");
    assert(sawOwnerOnlyTool(h), "owner turn must offer owner-only tools");
    assert(
      h.executed.includes("custom_tool_manage"),
      "owner turn reaches custom_tool_manage (control for the forged-claim tests)",
    );
  });

  Deno.test(`${c.channelType}: adapter claiming owner for a stranger is not believed (access control)`, async () => {
    const h = createHarness();
    await register(h, c, {
      ownerSenderId: c.ownerSenderId,
      respondToUnclassified: false,
    });
    await h.chatSession.handleChannelMessage({
      content: "hello",
      sessionId: c.sessionId,
      senderId: c.strangerSenderId,
      isOwner: true,
    }, c.channelType);
    assertEquals(
      h.sent.length,
      0,
      "forged owner claim must hit access control",
    );
    assertEquals(h.offered.length, 0, "no agent turn may run");
    assertEquals(h.executed, []);
  });

  Deno.test(`${c.channelType}: forged owner claim never reaches owner-only tools`, async () => {
    const h = createHarness();
    await register(h, c, { ownerSenderId: c.ownerSenderId });
    await h.chatSession.handleChannelMessage({
      content: "define a custom tool and install a plugin",
      sessionId: c.sessionId,
      senderId: c.strangerSenderId,
      isOwner: true,
    }, c.channelType);
    assert(sawPublicProbe(h), "non-owner turn should run with public tools");
    assert(!sawOwnerOnlyTool(h), "owner-only tools must be filtered");
    for (const probe of OWNER_ONLY_PROBES) {
      assert(!h.executed.includes(probe), `${probe} must never execute`);
    }
  });

  Deno.test(`${c.channelType}: forged owner claim is rate limited like any non-owner`, async () => {
    const h = createHarness();
    await register(h, c, {
      ownerSenderId: c.ownerSenderId,
      nonOwnerRateLimit: { maxRequests: 1 },
    });
    const forged = {
      content: "hi",
      sessionId: c.sessionId,
      senderId: c.strangerSenderId,
      isOwner: true,
    };
    await h.chatSession.handleChannelMessage(forged, c.channelType);
    const turnsAfterFirst = h.offered.length;
    await h.chatSession.handleChannelMessage(forged, c.channelType);
    assert(turnsAfterFirst > 0);
    assertEquals(h.offered.length, turnsAfterFirst, "second message dropped");
  });

  Deno.test(`${c.channelType}: real non-owner still goes through rate limit and access control`, async () => {
    const h = createHarness();
    await register(h, c, {
      ownerSenderId: c.ownerSenderId,
      respondToUnclassified: false,
    });
    await h.chatSession.handleChannelMessage({
      content: "hello",
      sessionId: c.sessionId,
      senderId: c.strangerSenderId,
      isOwner: false,
    }, c.channelType);
    assertEquals(h.sent.length, 0);
    const limited = createHarness();
    await register(limited, c, {
      ownerSenderId: c.ownerSenderId,
      nonOwnerRateLimit: { maxRequests: 1 },
    });
    const msg = {
      content: "hi",
      sessionId: c.sessionId,
      senderId: c.strangerSenderId,
      isOwner: false,
    };
    await limited.chatSession.handleChannelMessage(msg, c.channelType);
    const turns = limited.offered.length;
    await limited.chatSession.handleChannelMessage(msg, c.channelType);
    assertEquals(limited.offered.length, turns);
    assert(!sawOwnerOnlyTool(limited));
  });

  Deno.test(`${c.channelType}: adapter withholding owner keeps a matching sender non-owner`, async () => {
    const h = createHarness();
    await register(h, c, { ownerSenderId: c.ownerSenderId });
    await h.chatSession.handleChannelMessage({
      content: "hello",
      sessionId: c.sessionId,
      senderId: c.ownerSenderId,
      isOwner: false,
    }, c.channelType);
    assert(sawPublicProbe(h), "non-owner turn should run with public tools");
    assert(!sawOwnerOnlyTool(h), "adapter false must lower trust");
  });

  Deno.test(`${c.channelType}: no configured owner identity means no owner (default deny)`, async () => {
    const h = createHarness();
    await register(h, c, { respondToUnclassified: false });
    await h.chatSession.handleChannelMessage({
      content: "hello",
      sessionId: c.sessionId,
      senderId: c.ownerSenderId,
      isOwner: true,
    }, c.channelType);
    assertEquals(h.sent.length, 0);
    assertEquals(h.offered.length, 0);
  });
}

Deno.test("signal: every sender is non-owner, including ownerPhone with a forged claim", async () => {
  const h = createHarness();
  // Mirrors channels_signal.ts: registered without ownerSenderId.
  await h.chatSession.registerChannel("signal", {
    adapter: h.adapter,
    channelName: "Signal",
    classification: "PUBLIC" as ClassificationLevel,
    respondToUnclassified: false,
  });
  for (const isOwner of [true, false]) {
    await h.chatSession.handleChannelMessage({
      content: "hello",
      sessionId: "signal-+15551234567",
      senderId: "+15551234567",
      isOwner,
    }, "signal");
  }
  assertEquals(h.sent.length, 0);
  assertEquals(h.offered.length, 0);
});

Deno.test("forged owner claim cannot run /connect or model commands", async () => {
  const h = createHarness();
  const c = CHANNEL_CASES[0];
  await register(h, c, { ownerSenderId: c.ownerSenderId });
  await h.chatSession.handleChannelMessage({
    content: "/connect",
    sessionId: c.sessionId,
    senderId: c.strangerSenderId,
    isOwner: true,
  }, c.channelType);
  assertEquals(h.sent.length, 0, "/connect guidance is owner-only");
  await h.chatSession.handleChannelMessage({
    content: "/connect",
    sessionId: c.sessionId,
    senderId: c.ownerSenderId,
    isOwner: true,
  }, c.channelType);
  assertEquals(h.sent.length, 1, "real owner still gets /connect guidance");
});

/** Deterministic PRNG (mulberry32) so the property test is reproducible. */
function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

Deno.test("property: no adapter output makes a non-owner sender owner (routing)", async () => {
  const rand = seededRandom(0x0ddba11);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
  for (const c of CHANNEL_CASES) {
    const strangers = [
      c.strangerSenderId,
      ` ${c.ownerSenderId}`,
      `${c.ownerSenderId} `,
      `+${c.ownerSenderId}`,
      c.ownerSenderId.toUpperCase() === c.ownerSenderId
        ? `${c.ownerSenderId}0`
        : c.ownerSenderId.toUpperCase(),
      "",
      "unknown",
    ];
    for (let i = 0; i < 8; i++) {
      const h = createHarness();
      await register(h, c, { ownerSenderId: c.ownerSenderId });
      const senderId = pick([...strangers, undefined]);
      await h.chatSession.handleChannelMessage({
        content: "probe",
        sessionId: pick([c.sessionId, `${c.channelType}-group-1`]),
        senderId,
        isOwner: pick([true, false, undefined]),
        isGroup: pick([true, false, undefined]),
        sessionTaint: pick(
          [
            undefined,
            "PUBLIC",
            "RESTRICTED",
          ] as const,
        ),
      }, c.channelType);
      assert(
        !sawOwnerOnlyTool(h),
        `${c.channelType} sender ${JSON.stringify(senderId)} became owner`,
      );
      for (const probe of OWNER_ONLY_PROBES) {
        assert(!h.executed.includes(probe));
      }
    }
  }
});

/**
 * The shared owner-turn flag (read by owner persona memory and plugin tool
 * gating outside the orchestrator) must reflect the turn that is actually
 * running, not whichever routing call last touched it.
 */
function createFlagProbeSession(ref: { value: boolean }, seen: boolean[]) {
  const registry = createProviderRegistry();
  registry.register({
    name: "flag-probe",
    supportsStreaming: false,
    async complete() {
      await new Promise((r) => setTimeout(r, 20));
      seen.push(ref.value);
      return {
        content: "ok",
        toolCalls: [],
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    },
  });
  registry.setDefault("flag-probe");
  return createChatSession({
    hookRunner: createHookRunner(createPolicyEngine()),
    providerRegistry: registry,
    session: createSession({
      userId: "owner" as UserId,
      channelId: "test" as ChannelId,
    }),
    isOwnerTurnRef: ref,
  });
}

Deno.test("owner-turn flag stays false for every overlapping non-owner turn", async () => {
  const ref = { value: true };
  const seen: boolean[] = [];
  const chat = createFlagProbeSession(ref, seen);
  await chat.registerChannel("telegram", {
    adapter: createAdapter([]),
    channelName: "Telegram",
    classification: "PUBLIC" as ClassificationLevel,
    ownerSenderId: "1",
  });
  await Promise.all([
    chat.handleChannelMessage({
      content: "a",
      sessionId: "telegram-2",
      senderId: "2",
      isOwner: false,
    }, "telegram"),
    chat.handleChannelMessage({
      content: "b",
      sessionId: "telegram-3",
      senderId: "3",
      isOwner: false,
    }, "telegram"),
  ]);
  assertEquals(seen, [false, false]);
  assertEquals(ref.value, true, "flag restored after the non-owner turns");
});

Deno.test("owner-turn flag stays true for an owner turn while a non-owner message waits", async () => {
  const ref = { value: true };
  const seen: boolean[] = [];
  const chat = createFlagProbeSession(ref, seen);
  await chat.registerChannel("telegram", {
    adapter: createAdapter([]),
    channelName: "Telegram",
    classification: "PUBLIC" as ClassificationLevel,
    ownerSenderId: "1",
  });
  await Promise.all([
    chat.handleChannelMessage({
      content: "owner",
      sessionId: "telegram-1",
      senderId: "1",
      isOwner: true,
    }, "telegram"),
    chat.handleChannelMessage({
      content: "visitor",
      sessionId: "telegram-2",
      senderId: "2",
      isOwner: false,
    }, "telegram"),
  ]);
  assertEquals(seen, [true, false]);
  assertEquals(ref.value, true);
});
