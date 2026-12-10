/**
 * Live reload of the `channels` config section.
 *
 * Drives the REAL channel reloader and the REAL wire<Channel>Channel
 * functions with fake adapter factories and a chat session fake that keeps
 * channel state through the real `registerChannelState`. Proves:
 *  - add / remove / reconfigure take effect without a restart
 *  - an unchanged channel is never reconnected
 *  - an open session's taint is never lowered by a classification change
 *  - open conversations are told what changed
 *  - a new owner identity applies to the next message (gateway-enforced)
 *  - an invalid channels change is rejected with a WARN and changes nothing
 */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { publishConfig } from "../../src/gateway/startup/services/config_bus.ts";
import { initLogger, shutdownLogger } from "../../src/core/logger/logger.ts";
import type { TriggerFishConfig } from "../../src/core/config.ts";
import type {
  ChannelMessage,
  MessageHandler,
} from "../../src/channels/types.ts";
import type { ChannelRegistrationConfig } from "../../src/gateway/chat_types.ts";
import {
  type ChannelState,
  registerChannelState,
} from "../../src/gateway/chat_channel_routing.ts";
import type { ChatSessionConfig } from "../../src/gateway/chat_types.ts";
import {
  createChannelReloader,
  subscribeChannelReloader,
} from "../../src/gateway/startup/channels/channel_reload.ts";
import type { ChannelReloaderDeps } from "../../src/gateway/startup/channels/channel_reload.ts";
import type { RegisteredChannel } from "../../src/gateway/tools/session/session_tools.ts";
import type { ServiceAvailability } from "../../src/gateway/tools/defs/service_availability.ts";
import type { SignalDaemonState } from "../../src/gateway/startup/channels/channels_signal.ts";

interface FakeAdapter {
  readonly channel: string;
  readonly config: Record<string, unknown>;
  readonly sent: ChannelMessage[];
  connects: number;
  disconnects: number;
  handler?: MessageHandler;
}

interface Harness {
  readonly adapters: FakeAdapter[];
  readonly channelStates: Map<string, ChannelState>;
  readonly registrations: Map<string, ChannelRegistrationConfig>;
  readonly notificationChannels: string[];
  readonly ownerTurns: string[];
  readonly channelMessages: ChannelMessage[];
  readonly channelAdapters: Map<string, RegisteredChannel>;
  readonly availability: ServiceAvailability;
  readonly reloader: ReturnType<typeof createChannelReloader>;
}

function fakeFactory(adapters: FakeAdapter[], channel: string) {
  return (config: Record<string, unknown>) => {
    const fake: FakeAdapter = {
      channel,
      config,
      sent: [],
      connects: 0,
      disconnects: 0,
    };
    adapters.push(fake);
    return {
      classification: "PUBLIC",
      isOwner: false,
      connect() {
        fake.connects++;
        return Promise.resolve();
      },
      disconnect() {
        fake.disconnects++;
        return Promise.resolve();
      },
      send(msg: ChannelMessage) {
        fake.sent.push(msg);
        return Promise.resolve();
      },
      clearChat: () => Promise.resolve(),
      onMessage(handler: MessageHandler) {
        fake.handler = handler;
      },
      status: () => ({ connected: true, channelType: channel }),
    };
  };
}

function availability(): ServiceAvailability {
  return {
    google: false,
    github: false,
    caldav: false,
    notion: false,
    x: false,
    obsidian: false,
    signal: false,
    telegram: false,
    discord: false,
    whatsapp: false,
  };
}

function createHarness(
  extra: Partial<ChannelReloaderDeps> = {},
): Harness {
  const adapters: FakeAdapter[] = [];
  const channelStates = new Map<string, ChannelState>();
  const registrations = new Map<string, ChannelRegistrationConfig>();
  const notificationChannels: string[] = [];
  const ownerTurns: string[] = [];
  const channelMessages: ChannelMessage[] = [];
  const channelAdapters = new Map<string, RegisteredChannel>();
  const serviceAvailability = availability();
  const chatSession = {
    async registerChannel(type: string, config: ChannelRegistrationConfig) {
      registrations.set(type, config);
      await registerChannelState(
        channelStates,
        undefined as unknown as ChatSessionConfig["pairingService"],
        type,
        config,
      );
    },
    executeAgentTurn(content: string) {
      ownerTurns.push(content);
      return Promise.resolve();
    },
    handleChannelMessage(msg: ChannelMessage) {
      channelMessages.push(msg);
      return Promise.resolve();
    },
    clear() {},
  };
  const notificationService = {
    registerChannel(channel: { name: string }) {
      notificationChannels.push(channel.name);
    },
    unregisterChannel(name: string) {
      const kept = notificationChannels.filter((n) => n !== name);
      notificationChannels.splice(0, notificationChannels.length, ...kept);
    },
    flushPending: () => Promise.resolve(0),
  };
  const reloader = createChannelReloader({
    chatSession,
    notificationService,
    channelAdapters,
    serviceAvailability,
    adapterFactories: {
      telegram: fakeFactory(adapters, "telegram"),
      discord: fakeFactory(adapters, "discord"),
      whatsapp: fakeFactory(adapters, "whatsapp"),
      signal: fakeFactory(adapters, "signal"),
    },
    ...extra,
  } as unknown as ChannelReloaderDeps);
  return {
    adapters,
    channelStates,
    registrations,
    notificationChannels,
    ownerTurns,
    channelMessages,
    channelAdapters,
    availability: serviceAvailability,
    reloader,
  };
}

function config(channels: Record<string, unknown>): TriggerFishConfig {
  return { channels } as unknown as TriggerFishConfig;
}

function adaptersOf(h: Harness, channel: string): FakeAdapter[] {
  return h.adapters.filter((a) => a.channel === channel);
}

function latest(h: Harness, channel: string): FakeAdapter {
  const list = adaptersOf(h, channel);
  return list[list.length - 1];
}

const TELEGRAM = { botToken: "t", ownerId: 111 };
const DISCORD = { botToken: "d", ownerId: "42" };

/** A message from `senderId` in conversation `chatId`. */
function inbound(senderId: string, chatId: string, isOwner = true) {
  return { content: "hi", senderId, sessionId: chatId, isOwner };
}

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

Deno.test("channel reload: unchanged channels are not reconnected", async () => {
  const h = createHarness();
  const start = config({ telegram: TELEGRAM, discord: DISCORD });
  await h.reloader.wireConfiguredChannels(start);
  const outcome = await h.reloader.applyChannelsChange(
    start,
    config({
      telegram: TELEGRAM,
      discord: { ...DISCORD, classification: "INTERNAL" },
    }),
  );
  assertEquals(outcome.status, "applied");
  assertEquals(outcome.channels, ["discord"]);
  assertEquals(adaptersOf(h, "telegram").length, 1);
  assertEquals(adaptersOf(h, "telegram")[0].disconnects, 0);
  assertEquals(adaptersOf(h, "telegram")[0].connects, 1);
  assertEquals(adaptersOf(h, "discord").length, 2);
  assertEquals(adaptersOf(h, "discord")[0].disconnects, 1);
  assertEquals(latest(h, "discord").connects, 1);
});

Deno.test("channel reload: identical config is a no-op", async () => {
  const h = createHarness();
  const start = config({ telegram: TELEGRAM });
  await h.reloader.wireConfiguredChannels(start);
  const outcome = await h.reloader.applyChannelsChange(
    start,
    config({ telegram: { ...TELEGRAM } }),
  );
  assertEquals(outcome.status, "unchanged");
  assertEquals(h.adapters.length, 1);
  assertEquals(h.adapters[0].disconnects, 0);
});

Deno.test("channel reload: adds a channel live", async () => {
  const h = createHarness();
  const start = config({ telegram: TELEGRAM });
  await h.reloader.wireConfiguredChannels(start);
  await h.reloader.applyChannelsChange(
    start,
    config({ telegram: TELEGRAM, discord: DISCORD }),
  );
  assertEquals(latest(h, "discord").connects, 1);
  assert(h.channelAdapters.has("discord"));
  assertEquals(h.registrations.get("discord")?.ownerSenderId, "42");
  assertEquals(h.availability.discord, true);
  assertEquals(adaptersOf(h, "telegram")[0].disconnects, 0);
});

Deno.test("channel reload: removes a channel live and tells its conversations", async () => {
  const h = createHarness();
  const start = config({ telegram: TELEGRAM });
  await h.reloader.wireConfiguredChannels(start);
  assertEquals(h.availability.telegram, false); // startup detection is not ours
  const tg = latest(h, "telegram");
  tg.handler?.(inbound("111", "telegram-111"));
  await h.reloader.applyChannelsChange(start, config({}));
  assertEquals(tg.disconnects, 1);
  assertEquals(h.channelAdapters.has("telegram"), false);
  assertEquals(h.notificationChannels.includes("telegram"), false);
  assertEquals(tg.sent.length, 1);
  assertEquals(tg.sent[0].sessionId, "telegram-111");
  assertStringIncludes(tg.sent[0].content, "removed");
  assertEquals(h.availability.telegram, false);
});

Deno.test("channel reload: reconfigured channel tells open conversations what changed", async () => {
  const h = createHarness();
  const start = config({ telegram: TELEGRAM });
  await h.reloader.wireConfiguredChannels(start);
  latest(h, "telegram").handler?.(inbound("5", "telegram-5", false));
  await h.reloader.applyChannelsChange(
    start,
    config({ telegram: { ...TELEGRAM, classification: "INTERNAL" } }),
  );
  const fresh = latest(h, "telegram");
  assertEquals(fresh.connects, 1);
  assertEquals(fresh.sent.length, 1);
  assertEquals(fresh.sent[0].sessionId, "telegram-5");
  assertStringIncludes(fresh.sent[0].content, "classification is now INTERNAL");
  assertStringIncludes(
    fresh.sent[0].content,
    "New conversations use the new settings",
  );
  assertStringIncludes(
    fresh.sent[0].content,
    "keeps its current sensitivity level",
  );
  assertEquals(h.registrations.get("telegram")?.classification, "INTERNAL");
  assertEquals(h.channelAdapters.get("telegram")?.classification, "INTERNAL");
  assertEquals(
    h.notificationChannels.filter((n) => n === "telegram").length,
    1,
  );
  assertEquals(h.availability.telegram, true);
});

Deno.test("channel reload: an open session keeps its taint; new sessions use new settings", async () => {
  const h = createHarness();
  const start = config({
    telegram: { ...TELEGRAM, classification: "CONFIDENTIAL" },
  });
  await h.reloader.wireConfiguredChannels(start);
  const before = h.channelStates.get("telegram")!.userSessions;
  const open = before.getOrCreate("telegram", "5");
  before.updateSession("telegram", "5", { ...open, taint: "CONFIDENTIAL" });
  await h.reloader.applyChannelsChange(
    start,
    config({ telegram: { ...TELEGRAM, classification: "PUBLIC" } }),
  );
  const after = h.channelStates.get("telegram")!.userSessions;
  assert(after !== before);
  assertEquals(after.getSession("telegram", "5")?.taint, "CONFIDENTIAL");
  assertEquals(after.getSession("telegram", "5")?.id, open.id);
  // A turn still running on the previous state escalates the shared session.
  before.updateSession("telegram", "5", { ...open, taint: "RESTRICTED" });
  assertEquals(after.getSession("telegram", "5")?.taint, "RESTRICTED");
  assertEquals(after.getOrCreate("telegram", "6").taint, "PUBLIC");
  assertEquals(after.getClassification("6"), "PUBLIC");
});

Deno.test("channel reload: a new owner identity applies to the next message", async () => {
  const h = createHarness();
  const start = config({ telegram: TELEGRAM });
  await h.reloader.wireConfiguredChannels(start);
  const old = latest(h, "telegram");
  await h.reloader.applyChannelsChange(
    start,
    config({ telegram: { ...TELEGRAM, ownerId: 222 } }),
  );
  const fresh = latest(h, "telegram");
  assert(fresh !== old);
  assertEquals(h.registrations.get("telegram")?.ownerSenderId, "222");
  fresh.handler?.(inbound("111", "telegram-111"));
  assertEquals(h.ownerTurns.length, 0);
  assertEquals(h.channelMessages.length, 1);
  assertEquals(h.channelMessages[0].isOwner, false);
  fresh.handler?.(inbound("222", "telegram-222"));
  assertEquals(h.ownerTurns, ["hi"]);
  assertEquals(
    h.channelStates.get("telegram")?.ownerSenderId,
    "222",
  );
});

const INVALID_CHANGES: ReadonlyArray<[string, Record<string, unknown>]> = [
  ["bad classification", {
    telegram: { ...TELEGRAM, classification: "CONFIDENTAL" },
  }],
  ["bad owner id", { telegram: { ...TELEGRAM, ownerId: "abc" } }],
  ["missing bot token", { telegram: { ownerId: 111 } }],
  ["bad user classification", {
    telegram: { ...TELEGRAM, user_classifications: { "5": "TOP" } },
  }],
  ["entry not a map", { telegram: "yes" }],
  ["unquoted discord owner", {
    telegram: TELEGRAM,
    discord: { botToken: "d", ownerId: 42 },
  }],
];

for (const [label, channels] of INVALID_CHANGES) {
  Deno.test(`channel reload: rejects ${label} with WARN and keeps running channels`, async () => {
    const h = createHarness();
    const start = config({ telegram: TELEGRAM });
    await h.reloader.wireConfiguredChannels(start);
    let outcome;
    const lines = await captureLogs(async () => {
      outcome = await h.reloader.applyChannelsChange(start, config(channels));
    });
    assertEquals(outcome!.status, "rejected");
    assert(outcome!.problems.length > 0);
    assert(
      lines.some((l) =>
        l.includes("WARN") && l.includes("Channels config change rejected")
      ),
      lines.join("\n"),
    );
    assertEquals(h.adapters.length, 1);
    assertEquals(h.adapters[0].disconnects, 0);
    assertEquals(h.registrations.get("telegram")?.ownerSenderId, "111");
    assert(h.channelAdapters.has("telegram"));
  });
}

Deno.test("channel reload: one invalid channel rejects the whole change", async () => {
  const h = createHarness();
  const start = config({ telegram: TELEGRAM });
  await h.reloader.wireConfiguredChannels(start);
  const outcome = await h.reloader.applyChannelsChange(
    start,
    config({
      telegram: { ...TELEGRAM, classification: "INTERNAL" },
      discord: { ownerId: "1" },
    }),
  );
  assertEquals(outcome.status, "rejected");
  assertEquals(adaptersOf(h, "discord").length, 0);
  assertEquals(adaptersOf(h, "telegram").length, 1);
  assertEquals(h.registrations.get("telegram")?.classification, "PUBLIC");
});

Deno.test("channel reload: rejects a channels section that is not a map", async () => {
  const h = createHarness();
  const start = config({ telegram: TELEGRAM });
  await h.reloader.wireConfiguredChannels(start);
  const outcome = await h.reloader.applyChannelsChange(
    start,
    { channels: ["telegram"] } as unknown as TriggerFishConfig,
  );
  assertEquals(outcome.status, "rejected");
  assertEquals(h.adapters[0].disconnects, 0);
});

Deno.test("channel reload: changes apply one at a time in order", async () => {
  const h = createHarness();
  const a = config({ telegram: TELEGRAM });
  const b = config({ telegram: { ...TELEGRAM, classification: "INTERNAL" } });
  const c = config({
    telegram: { ...TELEGRAM, classification: "CONFIDENTIAL" },
  });
  await h.reloader.wireConfiguredChannels(a);
  await Promise.all([
    h.reloader.applyChannelsChange(a, b),
    h.reloader.applyChannelsChange(b, c),
  ]);
  const list = adaptersOf(h, "telegram");
  assertEquals(list.length, 3);
  assertEquals(list.map((x) => x.disconnects), [1, 1, 0]);
  assertEquals(h.registrations.get("telegram")?.classification, "CONFIDENTIAL");
});

Deno.test("channel reload: removing signal stops its daemon and shutdown sees the current one", async () => {
  const kills: string[] = [];
  const daemon = (tag: string): SignalDaemonState => ({
    handle: {
      child: {
        kill: () => {
          kills.push(tag);
        },
      },
    } as unknown as SignalDaemonState["handle"],
  });
  let wired = 0;
  const h = createHarness({
    wirers: {
      signal: () => Promise.resolve(daemon(`d${++wired}`)),
    },
  });
  const start = config({ signal: { endpoint: "tcp://x", account: "+1" } });
  await h.reloader.wireConfiguredChannels(start);
  assert(h.reloader.daemonState.handle !== null);
  const next = config({
    signal: { endpoint: "tcp://x", account: "+1", classification: "INTERNAL" },
  });
  await h.reloader.applyChannelsChange(start, next);
  assertEquals(kills, ["d1"]);
  assert(h.reloader.daemonState.handle !== null);
  await h.reloader.applyChannelsChange(next, config({}));
  assertEquals(kills, ["d1", "d2"]);
  assertEquals(h.reloader.daemonState.handle, null);
  assertEquals(h.availability.signal, false);
});

Deno.test("channel reload: a failing rewire does not stop other channels", async () => {
  const h = createHarness({
    wirers: {
      discord: () => Promise.reject(new Error("Discord connect refused")),
    },
  });
  const start = config({});
  await h.reloader.wireConfiguredChannels(start);
  const outcome = await h.reloader.applyChannelsChange(
    start,
    config({
      discord: DISCORD,
      whatsapp: { accessToken: "a", phoneNumberId: "p", verifyToken: "v" },
    }),
  );
  assertEquals(outcome.status, "applied");
  assertEquals(latest(h, "whatsapp").connects, 1);
});

Deno.test("channel reload: a re-added channel starts clean and sends no stale notice", async () => {
  const h = createHarness();
  const start = config({ telegram: TELEGRAM });
  await h.reloader.wireConfiguredChannels(start);
  latest(h, "telegram").handler?.(inbound("5", "telegram-5", false));
  await h.reloader.applyChannelsChange(start, config({}));
  let readded;
  const lines = await captureLogs(async () => {
    readded = await h.reloader.applyChannelsChange(config({}), start);
  });
  assertEquals(readded!.status, "applied");
  assert(
    !lines.some((l) => l.includes("Channel rewire failed")),
    lines.join("\n"),
  );
  const fresh = latest(h, "telegram");
  assertEquals(fresh.connects, 1);
  assertEquals(fresh.sent.length, 0);
  await h.reloader.applyChannelsChange(
    start,
    config({ telegram: { ...TELEGRAM, classification: "INTERNAL" } }),
  );
  assertEquals(latest(h, "telegram").sent.length, 0);
});

Deno.test("channel reload on the config bus: an invalid channel rejects the whole file", async () => {
  const h = createHarness();
  const live = {
    ...config({ telegram: TELEGRAM }),
    debug: false,
  } as TriggerFishConfig;
  await h.reloader.wireConfiguredChannels(live);
  const stop = subscribeChannelReloader(live, h.reloader);
  const warnings: string[] = [];
  const log = {
    warn: (message: string) => void warnings.push(message),
    error: (message: string) => void warnings.push(message),
  };
  try {
    const invalid = {
      ...config({ telegram: TELEGRAM, discord: { ownerId: "1" } }),
      debug: true,
    } as TriggerFishConfig;
    await assertRejects(() => publishConfig(live, invalid, { log }));
    assertEquals(live.debug, false, "no other key applied");
    assertEquals(adaptersOf(h, "discord").length, 0);
    assert(warnings.some((message) => message.includes("rejected")));

    const valid = config({
      telegram: { ...TELEGRAM, classification: "INTERNAL" },
    });
    assert(await publishConfig(live, valid, { log }));
    assertEquals(h.registrations.get("telegram")?.classification, "INTERNAL");
    assertEquals(adaptersOf(h, "telegram").length, 2);
  } finally {
    stop();
  }
});
