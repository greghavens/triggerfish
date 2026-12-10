/**
 * Units behind the live channels reload: entry validation, the change
 * notice, adapter tracking, notification channel removal, channel
 * availability and the live Signal tool group of the main session.
 */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { findChannelEntryProblems } from "../../src/gateway/startup/channels/channel_reload_validation.ts";
import {
  buildChannelChangeNotice,
} from "../../src/gateway/startup/channels/channel_reload_notice.ts";
import { createChannelAdapterTracker } from "../../src/gateway/startup/channels/channel_adapter_tracker.ts";
import { detectChannelAvailability } from "../../src/gateway/startup/channels/channel_availability.ts";
import { changedChannelNames } from "../../src/gateway/startup/channels/channel_reload.ts";
import { createNotificationService } from "../../src/gateway/notifications/notifications.ts";
import { createMemoryStorage } from "../../src/core/storage/memory.ts";
import { buildChatSessionDynamicOptions } from "../../src/gateway/startup/services/chat_session_assembly.ts";
import type { ChatSessionDeps } from "../../src/gateway/startup/services/chat_session.ts";
import type { TriggerFishConfig } from "../../src/core/config.ts";
import type {
  ChannelMessage,
  MessageHandler,
} from "../../src/channels/types.ts";
import type { UserId } from "../../src/core/types/session.ts";

Deno.test("validation: a removed channel has no problems", () => {
  assertEquals(findChannelEntryProblems("telegram", undefined), []);
});

Deno.test("validation: valid entries pass for every channel", () => {
  assertEquals(
    findChannelEntryProblems("telegram", {
      botToken: "t",
      ownerId: "0123",
      classification: "INTERNAL",
      user_classifications: { "5": "CONFIDENTIAL" },
      respond_to_unclassified: false,
    }),
    [],
  );
  assertEquals(
    findChannelEntryProblems("discord", { botToken: "d", ownerId: "1" }),
    [],
  );
  assertEquals(
    findChannelEntryProblems("whatsapp", {
      accessToken: "a",
      phoneNumberId: "p",
      verifyToken: "v",
      ownerPhone: "+1555",
      pairing: true,
      pairing_classification: "INTERNAL",
    }),
    [],
  );
  assertEquals(
    findChannelEntryProblems("signal", {
      endpoint: "tcp://x",
      account: "+1",
      groups: { g: { mode: "always", classification: "INTERNAL" } },
    }),
    [],
  );
});

const INVALID: ReadonlyArray<
  [Parameters<typeof findChannelEntryProblems>[0], unknown, string]
> = [
  ["telegram", "x", "channels.telegram must be a map"],
  ["telegram", [], "channels.telegram must be a map"],
  ["telegram", null, "channels.telegram must be a map"],
  ["telegram", { ownerId: 1 }, "channels.telegram.botToken is required"],
  ["telegram", { botToken: "" }, "channels.telegram.botToken is required"],
  [
    "telegram",
    { botToken: "t", ownerId: -1 },
    "channels.telegram.ownerId is not a Telegram user id",
  ],
  [
    "telegram",
    { botToken: "t", classification: "SECRET" },
    "channels.telegram.classification is not a classification level",
  ],
  [
    "telegram",
    { botToken: "t", classification: 3 },
    "channels.telegram.classification is not a classification level",
  ],
  [
    "whatsapp",
    {
      accessToken: "a",
      phoneNumberId: "p",
      verifyToken: "v",
      pairing_classification: "X",
    },
    "channels.whatsapp.pairing_classification is not a classification level",
  ],
  [
    "telegram",
    { botToken: "t", respond_to_unclassified: "no" },
    "channels.telegram.respond_to_unclassified must be true or false",
  ],
  [
    "signal",
    { endpoint: "e", account: "a", pairing: 1 },
    "channels.signal.pairing must be true or false",
  ],
  [
    "telegram",
    { botToken: "t", user_classifications: ["x"] },
    "channels.telegram.user_classifications must be a map",
  ],
  [
    "telegram",
    { botToken: "t", user_classifications: { "5": "NOPE" } },
    "channels.telegram.user_classifications.5 is not a classification level",
  ],
  [
    "telegram",
    { botToken: "t", user_classifications: { "5": undefined } },
    "channels.telegram.user_classifications.5 is not a classification level",
  ],
  ["discord", { ownerId: "1" }, "channels.discord.botToken is required"],
  [
    "discord",
    { botToken: "d", ownerId: 42 },
    "channels.discord.ownerId must be a quoted string",
  ],
  [
    "whatsapp",
    { accessToken: "a", phoneNumberId: "p" },
    "channels.whatsapp.verifyToken is required",
  ],
  [
    "whatsapp",
    { phoneNumberId: "p", verifyToken: "v" },
    "channels.whatsapp.accessToken is required",
  ],
  [
    "whatsapp",
    { accessToken: "a", verifyToken: "v" },
    "channels.whatsapp.phoneNumberId is required",
  ],
  [
    "whatsapp",
    {
      accessToken: "a",
      phoneNumberId: "p",
      verifyToken: "v",
      ownerPhone: 1555,
    },
    "channels.whatsapp.ownerPhone must be a quoted string",
  ],
  ["signal", { account: "+1" }, "channels.signal.endpoint is required"],
  ["signal", { endpoint: "e" }, "channels.signal.account is required"],
  [
    "signal",
    { endpoint: "e", account: "a", ownerPhone: 15 },
    "channels.signal.ownerPhone must be a quoted string",
  ],
  [
    "signal",
    { endpoint: "e", account: "a", groups: [] },
    "channels.signal.groups must be a map",
  ],
  [
    "signal",
    { endpoint: "e", account: "a", groups: { g: { classification: "Z" } } },
    "channels.signal.groups.g is invalid",
  ],
  [
    "signal",
    { endpoint: "e", account: "a", groups: { g: "always" } },
    "channels.signal.groups.g is invalid",
  ],
];

for (const [channel, entry, problem] of INVALID) {
  Deno.test(`validation: ${problem}`, () => {
    assertEquals(findChannelEntryProblems(channel, entry), [problem]);
  });
}

Deno.test("validation: problems never echo a value", () => {
  const problems = findChannelEntryProblems("discord", {
    botToken: "",
    ownerId: 123456789,
    classification: "SUPERSECRETVALUE",
  });
  assert(problems.length > 0);
  assert(!problems.join(" ").includes("SUPERSECRETVALUE"));
  assert(!problems.join(" ").includes("123456789"));
});

Deno.test("notice: names each changed aspect without values", () => {
  const notice = buildChannelChangeNotice(
    { botToken: "old-secret", ownerId: 1, classification: "PUBLIC" },
    {
      botToken: "new-secret",
      ownerId: 2,
      classification: "CONFIDENTIAL",
      user_classifications: { "5": "INTERNAL" },
    },
  );
  assertStringIncludes(notice, "Channel settings changed: ");
  assertStringIncludes(notice, "classification is now CONFIDENTIAL");
  assertStringIncludes(notice, "the channel owner changed");
  assertStringIncludes(notice, "per-user classifications changed");
  assertStringIncludes(notice, "other settings changed (botToken)");
  assertStringIncludes(
    notice,
    "New conversations use the new settings; this conversation keeps its current sensitivity level.",
  );
  assert(!notice.includes("secret"));
});

Deno.test("notice: a removed classification reads as PUBLIC", () => {
  const notice = buildChannelChangeNotice(
    { classification: "INTERNAL" },
    {},
  );
  assertStringIncludes(notice, "classification is now PUBLIC");
  assert(!notice.includes("owner"));
  assert(!notice.includes("other settings"));
});

Deno.test("notice: only an unrelated setting changed", () => {
  const notice = buildChannelChangeNotice(
    { respond_to_unclassified: true },
    { respond_to_unclassified: false },
  );
  assertStringIncludes(
    notice,
    "other settings changed (respond_to_unclassified)",
  );
  assert(!notice.includes("classification is now"));
});

function fakeAdapter(log: string[]) {
  let handler: MessageHandler | undefined;
  return {
    adapter: {
      classification: "PUBLIC" as const,
      isOwner: false,
      connect: () => Promise.resolve(),
      disconnect: () => Promise.resolve(),
      send: (msg: ChannelMessage) => {
        log.push(msg.content);
        return Promise.resolve();
      },
      onMessage(h: MessageHandler) {
        handler = h;
      },
      status: () => ({ connected: true, channelType: "telegram" }),
    },
    fire: (msg: ChannelMessage) => handler?.(msg),
  };
}

Deno.test("tracker: records live adapter and conversations, passes messages through", async () => {
  const sent: string[] = [];
  const fake = fakeAdapter(sent);
  const tracker = createChannelAdapterTracker({
    telegram: () => fake.adapter as never,
  });
  const built = tracker.factories.telegram!({ botToken: "t" } as never);
  const received: ChannelMessage[] = [];
  built.onMessage((msg) => received.push(msg));
  fake.fire({ content: "a", sessionId: "c1" });
  fake.fire({ content: "b", sessionId: "c2" });
  fake.fire({ content: "c", sessionId: "c1" });
  fake.fire({ content: "d" });
  fake.fire({ content: "e", sessionId: "" });
  assertEquals(received.map((m) => m.content), ["a", "b", "c", "d", "e"]);
  assertEquals(tracker.conversations("telegram"), ["c2", "c1"]);
  assertEquals(tracker.liveAdapter("telegram"), built);
  await built.send({ content: "x" });
  assertEquals(sent, ["x"]);
  assertEquals(built.classification, "PUBLIC");
  assertEquals(tracker.releaseAdapter("telegram"), built);
  assertEquals(tracker.liveAdapter("telegram"), undefined);
  tracker.forgetConversations("telegram");
  assertEquals(tracker.conversations("telegram"), []);
});

Deno.test("tracker: keeps only the most recent 256 conversations", () => {
  const fake = fakeAdapter([]);
  const tracker = createChannelAdapterTracker({
    discord: () => fake.adapter as never,
  });
  tracker.factories.discord!({} as never).onMessage(() => {});
  for (let i = 0; i < 300; i++) fake.fire({ content: "m", sessionId: `c${i}` });
  const seen = tracker.conversations("discord");
  assertEquals(seen.length, 256);
  assertEquals(seen[0], "c44");
  assertEquals(seen[255], "c299");
});

Deno.test("notifications: unregisterChannel removes only that channel", async () => {
  const svc = createNotificationService(createMemoryStorage());
  const delivered: string[] = [];
  const channel = (name: string) => ({
    name,
    classification: "RESTRICTED" as const,
    send: (msg: string) => {
      delivered.push(`${name}:${msg}`);
      return Promise.resolve();
    },
  });
  svc.registerChannel(channel("telegram"));
  svc.registerChannel(channel("cli"));
  svc.registerChannel(channel("telegram"));
  svc.unregisterChannel("telegram");
  await svc.deliver({
    userId: "owner" as UserId,
    message: "hello",
    priority: "normal",
  });
  assertEquals(delivered, ["cli:hello"]);
});

Deno.test("availability: follows the channels config", () => {
  assertEquals(detectChannelAvailability({} as TriggerFishConfig), {
    signal: false,
    telegram: false,
    discord: false,
    whatsapp: false,
  });
  assertEquals(
    detectChannelAvailability({
      channels: {
        signal: {},
        telegram: { botToken: "t" },
        discord: {},
        whatsapp: {},
      },
    } as unknown as TriggerFishConfig),
    { signal: true, telegram: true, discord: true, whatsapp: true },
  );
  assertEquals(
    detectChannelAvailability({
      channels: { telegram: {} },
    } as unknown as TriggerFishConfig).telegram,
    false,
  );
});

Deno.test("changedChannelNames: only differing live channels", () => {
  const a = { channels: { telegram: { botToken: "t" }, slack: { x: 1 } } };
  const b = {
    channels: { telegram: { botToken: "t" }, slack: { x: 2 }, signal: {} },
  };
  assertEquals(
    changedChannelNames(
      a as unknown as TriggerFishConfig,
      b as unknown as TriggerFishConfig,
    ),
    ["signal"],
  );
  assertEquals(
    changedChannelNames(
      a as unknown as TriggerFishConfig,
      { channels: "x" } as unknown as TriggerFishConfig,
    ),
    ["telegram"],
  );
});

Deno.test("main session: the Signal tool group follows live availability", () => {
  const serviceAvailability = { github: false, signal: false };
  const options = buildChatSessionDynamicOptions({
    mcpWiring: null,
    isTidepoolCallRef: { value: false },
    tidepoolToolsRef: { value: undefined },
    state: { session: { taint: "PUBLIC", bumpersEnabled: false } },
    serviceAvailability,
    config: { models: {}, plugins: {} },
  } as unknown as ChatSessionDeps);
  const names = () => options.getExtraTools().map((tool) => tool.name);
  assert(!names().some((name) => name.startsWith("signal_")));
  Object.assign(serviceAvailability, { signal: true });
  assert(names().some((name) => name.startsWith("signal_")));
});
