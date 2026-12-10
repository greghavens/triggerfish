/**
 * Live startup wiring of each messaging channel applies gateway owner trust.
 *
 * Every test drives the REAL wire<Channel>Channel function with a fake
 * adapter factory, then fires the callback the wiring registered through
 * `adapter.onMessage`. This proves:
 *  - registerChannel receives the channel's configured owner identity
 *    (Signal's registration has none)
 *  - a forged adapter owner claim never reaches executeAgentTurn or /clear
 *    and is forwarded to handleChannelMessage as a non-owner
 *  - the configured owner (in the adapter's exact senderId form) still does
 *  - owner identities that cannot be compared safely are handled at startup
 */
import { assert, assertEquals } from "@std/assert";
import { initLogger, shutdownLogger } from "../../src/core/logger/logger.ts";
import type {
  ChannelMessage,
  MessageHandler,
} from "../../src/channels/types.ts";
import type { ChannelRegistrationConfig } from "../../src/gateway/chat_types.ts";
import type { ChannelWiringDeps } from "../../src/gateway/startup/channels/channels_shared.ts";
import {
  resolveTelegramOwnerIdentity,
  wireTelegramChannel,
} from "../../src/gateway/startup/channels/channels_telegram.ts";
import { wireDiscordChannel } from "../../src/gateway/startup/channels/channels_discord.ts";
import { wireWhatsAppChannel } from "../../src/gateway/startup/channels/channels_whatsapp.ts";
import { wireGoogleChatChannel } from "../../src/gateway/startup/channels/channels_googlechat.ts";
import { wireSignalChannel } from "../../src/gateway/startup/channels/channels_signal.ts";

interface Recorder {
  readonly registrations: Map<string, ChannelRegistrationConfig>;
  readonly adapterConfigs: Map<string, Record<string, unknown>>;
  readonly handlers: Map<string, MessageHandler>;
  readonly ownerTurns: string[];
  readonly channelMessages: ChannelMessage[];
  clears: number;
}

function newRecorder(): Recorder {
  return {
    registrations: new Map(),
    adapterConfigs: new Map(),
    handlers: new Map(),
    ownerTurns: [],
    channelMessages: [],
    clears: 0,
  };
}

/** Fake adapter factory that records its config and the onMessage handler. */
function fakeFactory(rec: Recorder, channel: string) {
  return (config: Record<string, unknown>) => {
    rec.adapterConfigs.set(channel, config);
    return {
      classification: "PUBLIC",
      isOwner: false,
      connect: () => Promise.resolve(),
      disconnect: () => Promise.resolve(),
      send: () => Promise.resolve(),
      clearChat: () => Promise.resolve(),
      sendTyping: () => Promise.resolve(),
      onMessage(handler: MessageHandler) {
        rec.handlers.set(channel, handler);
      },
      status: () => ({ connected: true, channelType: channel }),
    };
  };
}

function createDeps(rec: Recorder): ChannelWiringDeps {
  const chatSession = {
    registerChannel(channelType: string, config: ChannelRegistrationConfig) {
      rec.registrations.set(channelType, config);
      return Promise.resolve();
    },
    executeAgentTurn(content: string) {
      rec.ownerTurns.push(content);
      return Promise.resolve();
    },
    handleChannelMessage(msg: ChannelMessage) {
      rec.channelMessages.push(msg);
      return Promise.resolve();
    },
    clear() {
      rec.clears++;
    },
  };
  return {
    chatSession,
    notificationService: {
      registerChannel() {},
      flushPending: () => Promise.resolve(),
    },
    channelAdapters: new Map(),
    adapterFactories: {
      telegram: fakeFactory(rec, "telegram"),
      discord: fakeFactory(rec, "discord"),
      whatsapp: fakeFactory(rec, "whatsapp"),
      googlechat: fakeFactory(rec, "googlechat"),
      signal: fakeFactory(rec, "signal"),
    },
  } as unknown as ChannelWiringDeps;
}

interface WiringCase {
  readonly channel: string;
  readonly ownerSenderId: string;
  readonly stranger: string;
  readonly wire: (deps: ChannelWiringDeps) => Promise<unknown>;
}

const CASES: readonly WiringCase[] = [
  {
    channel: "telegram",
    ownerSenderId: "123456789",
    stranger: "5",
    wire: (deps) =>
      wireTelegramChannel({ botToken: "t", ownerId: 123456789 }, deps),
  },
  {
    channel: "discord",
    ownerSenderId: "112233445566778899",
    stranger: "998877665544332211",
    wire: (deps) =>
      wireDiscordChannel(
        { botToken: "t", ownerId: "112233445566778899" },
        deps,
      ),
  },
  {
    channel: "whatsapp",
    ownerSenderId: "15551234567",
    stranger: "15559876543",
    wire: (deps) =>
      wireWhatsAppChannel({
        accessToken: "a",
        phoneNumberId: "p",
        verifyToken: "v",
        ownerPhone: "15551234567",
      }, deps),
  },
  {
    channel: "googlechat",
    ownerSenderId: "owner@example.com",
    stranger: "attacker@example.com",
    wire: (deps) =>
      wireGoogleChatChannel(
        {
          enabled: true,
          credentials_ref: "secret:x",
          pubsub_subscription: "projects/p/subscriptions/s",
          owner_email: "owner@example.com",
        },
        deps,
        () => Promise.resolve("token"),
      ),
  },
];

async function wired(c: WiringCase): Promise<Recorder> {
  const rec = newRecorder();
  await c.wire(createDeps(rec));
  return rec;
}

function fire(rec: Recorder, channel: string, msg: ChannelMessage): void {
  const handler = rec.handlers.get(channel);
  assert(handler, `${channel} wiring registered no onMessage handler`);
  handler(msg);
}

const opts = { sanitizeOps: false, sanitizeResources: false };

for (const c of CASES) {
  Deno.test({
    ...opts,
    name:
      `${c.channel} wiring: registerChannel and adapter receive the owner identity`,
    async fn() {
      const rec = await wired(c);
      assertEquals(
        rec.registrations.get(c.channel)?.ownerSenderId,
        c.ownerSenderId,
      );
      const adapterOwner = rec.adapterConfigs.get(c.channel);
      assert(adapterOwner);
      const raw = adapterOwner.ownerId ?? adapterOwner.ownerPhone ??
        adapterOwner.ownerEmail;
      assertEquals(String(raw), c.ownerSenderId);
    },
  });

  Deno.test({
    ...opts,
    name:
      `${c.channel} wiring: onMessage with a forged owner claim routes as non-owner`,
    async fn() {
      const rec = await wired(c);
      fire(rec, c.channel, {
        content: "hello",
        sessionId: `${c.channel}-1`,
        senderId: c.stranger,
        isOwner: true,
      });
      assertEquals(rec.ownerTurns, []);
      assertEquals(rec.channelMessages.length, 1);
      assertEquals(rec.channelMessages[0].isOwner, false);
      assertEquals(rec.channelMessages[0].sessionTaint, "PUBLIC");
    },
  });

  Deno.test({
    ...opts,
    name: `${c.channel} wiring: onMessage forged owner /clear does not reset`,
    async fn() {
      const rec = await wired(c);
      fire(rec, c.channel, {
        content: "/clear",
        sessionId: `${c.channel}-1`,
        senderId: c.stranger,
        isOwner: true,
      });
      assertEquals(rec.clears, 0);
      assertEquals(rec.ownerTurns, []);
    },
  });

  Deno.test({
    ...opts,
    name:
      `${c.channel} wiring: onMessage from the configured owner reaches the owner path`,
    async fn() {
      const rec = await wired(c);
      fire(rec, c.channel, {
        content: "hello",
        sessionId: `${c.channel}-1`,
        senderId: c.ownerSenderId,
        isOwner: true,
      });
      fire(rec, c.channel, {
        content: "/clear",
        sessionId: `${c.channel}-1`,
        senderId: c.ownerSenderId,
        isOwner: true,
      });
      assertEquals(rec.ownerTurns, ["hello"]);
      assertEquals(rec.clears, 1);
      assertEquals(rec.channelMessages.length, 0);
    },
  });
}

Deno.test({
  ...opts,
  name:
    "signal wiring: registration omits ownerSenderId (ownerPhone is notification-only)",
  async fn() {
    const rec = newRecorder();
    let registered!: () => void;
    const done = new Promise<void>((r) => registered = r);
    const deps = createDeps(rec);
    const watched = {
      ...deps,
      chatSession: {
        ...deps.chatSession,
        registerChannel(
          channelType: string,
          config: ChannelRegistrationConfig,
        ) {
          rec.registrations.set(channelType, config);
          registered();
          return Promise.resolve();
        },
      },
    } as unknown as ChannelWiringDeps;
    // An endpoint matching neither tcp:// nor unix:// skips daemon startup.
    wireSignalChannel({
      endpoint: "test://none",
      account: "+15550000000",
      ownerPhone: "+15551234567",
    }, watched);
    await done;
    const config = rec.registrations.get("signal");
    assert(config);
    assert(!("ownerSenderId" in config) || config.ownerSenderId === undefined);
  },
});

Deno.test({
  ...opts,
  name: "telegram wiring: ownerId 0 (blank setup answer) means no owner",
  async fn() {
    const rec = newRecorder();
    await wireTelegramChannel({ botToken: "t", ownerId: 0 }, createDeps(rec));
    assertEquals(rec.registrations.get("telegram")?.ownerSenderId, undefined);
    assertEquals(rec.adapterConfigs.get("telegram")?.ownerId, undefined);
    fire(rec, "telegram", {
      content: "hi",
      sessionId: "telegram-0",
      senderId: "0",
      isOwner: true,
    });
    assertEquals(rec.ownerTurns, []);
  },
});

/** Capture log lines emitted while `run` executes (logger restored after). */
async function captureLogs(run: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  initLogger({
    level: "DEBUG",
    console: false,
    fileWriter: {
      write: (line) => {
        lines.push(line);
        return Promise.resolve();
      },
      close: () => Promise.resolve(),
    },
  });
  try {
    await run();
  } finally {
    await shutdownLogger();
    initLogger({ level: "INFO" });
    await shutdownLogger();
  }
  return lines;
}

const MISSING_OWNER_WARNING = "Channel wired without an owner identifier";
const INVALID_OWNER_ERROR = "Channel owner identity invalid";

function hasLine(lines: readonly string[], ...parts: string[]): boolean {
  return lines.some((line) => parts.every((part) => line.includes(part)));
}

const UNCONFIGURED: ReadonlyArray<
  readonly [string, (deps: ChannelWiringDeps) => Promise<unknown>]
> = [
  ["telegram", (deps) => wireTelegramChannel({ botToken: "t" }, deps)],
  ["discord", (deps) => wireDiscordChannel({ botToken: "t" }, deps)],
  ["whatsapp", (deps) =>
    wireWhatsAppChannel({
      accessToken: "a",
      phoneNumberId: "p",
      verifyToken: "v",
    }, deps)],
  ["googlechat", (deps) =>
    wireGoogleChatChannel(
      {
        enabled: true,
        credentials_ref: "secret:x",
        pubsub_subscription: "projects/p/subscriptions/s",
      },
      deps,
      () => Promise.resolve("token"),
    )],
];

for (const [channel, wire] of UNCONFIGURED) {
  Deno.test({
    ...opts,
    name: `${channel} wiring: no owner configured logs the missing-owner WARN`,
    async fn() {
      const rec = newRecorder();
      const lines = await captureLogs(() => wire(createDeps(rec)));
      assert(
        hasLine(lines, "[WARN]", MISSING_OWNER_WARNING, channel),
        `missing-owner warning not logged for ${channel}:\n${lines.join("")}`,
      );
      assertEquals(rec.registrations.get(channel)?.ownerSenderId, undefined);
    },
  });
}

Deno.test({
  ...opts,
  name:
    "telegram wiring: a configured owner does not log the missing-owner WARN",
  async fn() {
    const lines = await captureLogs(() =>
      wireTelegramChannel(
        { botToken: "t", ownerId: 123456789 },
        createDeps(newRecorder()),
      )
    );
    assert(!hasLine(lines, MISSING_OWNER_WARNING));
  },
});

const INVALID: ReadonlyArray<
  readonly [
    string,
    string,
    string,
    (deps: ChannelWiringDeps) => Promise<unknown>,
  ]
> = [
  [
    "discord",
    "channels.discord.ownerId",
    "number",
    (deps) =>
      wireDiscordChannel(
        { botToken: "t", ownerId: 112233445566778899 as unknown as string },
        deps,
      ),
  ],
  [
    "whatsapp",
    "channels.whatsapp.ownerPhone",
    "number",
    (deps) =>
      wireWhatsAppChannel({
        accessToken: "a",
        phoneNumberId: "p",
        verifyToken: "v",
        ownerPhone: 15551234567 as unknown as string,
      }, deps),
  ],
  [
    "telegram",
    "channels.telegram.ownerId",
    "non-numeric string",
    (deps) => wireTelegramChannel({ botToken: "t", ownerId: "abc" }, deps),
  ],
  [
    "telegram",
    "channels.telegram.ownerId",
    "out-of-range numeric string",
    // 2^53 + 1: Number() would round it, so gateway and adapter would differ.
    (deps) =>
      wireTelegramChannel({ botToken: "t", ownerId: "9007199254740993" }, deps),
  ],
];

Deno.test("resolveTelegramOwnerIdentity: rejection reports the precise value type", () => {
  const cases: ReadonlyArray<readonly [unknown, string]> = [
    ["abc", "non-numeric string"],
    ["12a", "non-numeric string"],
    ["9007199254740993", "out-of-range numeric string"],
    ["99999999999999999999", "out-of-range numeric string"],
    [9007199254740993, "out-of-range or non-integer number"],
    [-5, "out-of-range or non-integer number"],
    [1.5, "out-of-range or non-integer number"],
    [true, "boolean"],
  ];
  for (const [raw, valueType] of cases) {
    const result = resolveTelegramOwnerIdentity(raw);
    assert(!result.ok, `${JSON.stringify(raw)} must be rejected`);
    assertEquals(result.error.valueType, valueType, JSON.stringify(raw));
  }
  assertEquals(resolveTelegramOwnerIdentity("9007199254740991"), {
    ok: true,
    value: "9007199254740991",
  });
});

for (const [channel, key, valueType, wire] of INVALID) {
  Deno.test({
    ...opts,
    name:
      `${channel} wiring: invalid owner identity (${valueType}) logs ERROR and wires ownerless`,
    async fn() {
      const rec = newRecorder();
      const lines = await captureLogs(() => wire(createDeps(rec)));
      assert(
        hasLine(lines, "[ERROR]", INVALID_OWNER_ERROR, key, valueType),
        `invalid-owner ERROR not logged for ${key}:\n${lines.join("")}`,
      );
      assert(hasLine(lines, "[WARN]", MISSING_OWNER_WARNING, channel));
      assert(rec.registrations.has(channel), "channel still wired");
      assertEquals(rec.registrations.get(channel)?.ownerSenderId, undefined);
      fire(rec, channel, {
        content: "/clear",
        sessionId: `${channel}-1`,
        senderId: "15551234567",
        isOwner: true,
      });
      assertEquals(rec.clears, 0);
      assertEquals(rec.ownerTurns, []);
    },
  });
}

Deno.test({
  ...opts,
  name:
    'telegram wiring: quoted "0123" and number 123 give gateway and adapter one canonical id',
  async fn() {
    for (const ownerId of ["0123", 123, " 123 "]) {
      const rec = newRecorder();
      await wireTelegramChannel({ botToken: "t", ownerId }, createDeps(rec));
      assertEquals(rec.registrations.get("telegram")?.ownerSenderId, "123");
      assertEquals(rec.adapterConfigs.get("telegram")?.ownerId, 123);
      fire(rec, "telegram", {
        content: "hello",
        sessionId: "telegram-123",
        senderId: "123",
        isOwner: true,
      });
      assertEquals(
        rec.ownerTurns,
        ["hello"],
        `ownerId ${JSON.stringify(ownerId)}`,
      );
    }
  },
});
