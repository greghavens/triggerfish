/**
 * `triggerfish config set` and the setup prompts must keep channel owner
 * identities usable: owner-identity keys stay strings (never YAML numbers),
 * and a blank Telegram owner answer leaves ownerId unset instead of 0.
 */
import { assertEquals } from "@std/assert";
import { parse, stringify } from "@std/yaml";
import { coerceConfigValue } from "../../src/cli/config/config_crud.ts";
import { parseTelegramOwnerIdAnswer } from "../../src/cli/config/config.ts";

Deno.test("config set keeps channel owner-identity keys as strings through YAML", () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["channels.whatsapp.ownerPhone", "15551234567"],
    ["channels.discord.ownerId", "112233445566778899"],
    ["channels.telegram.ownerId", "123456789"],
    ["channels.slack.ownerId", "123"],
    ["channels.signal.ownerPhone", "15551234567"],
    ["channels.email.ownerEmail", "42"],
    ["channels.googlechat.owner_email", "42"],
    ["channels.googlechat.owner_space_id", "42"],
  ];
  for (const [key, raw] of cases) {
    const value = coerceConfigValue(key, raw);
    assertEquals(value, raw, key);
    const [, channel, field] = key.split(".");
    const roundTrip = parse(
      stringify({ channels: { [channel]: { [field]: value } } }),
    ) as Record<string, Record<string, Record<string, unknown>>>;
    assertEquals(roundTrip.channels[channel][field], raw, `${key} YAML`);
  }
});

Deno.test("config set still coerces ordinary numeric and boolean keys", () => {
  assertEquals(
    coerceConfigValue("channels.whatsapp.webhookPort", "8443"),
    8443,
  );
  assertEquals(coerceConfigValue("channels.signal.pairing", "true"), true);
  assertEquals(coerceConfigValue("ownerPhone", "15551234567"), 15551234567);
});

Deno.test("parseTelegramOwnerIdAnswer never yields 0 or a partial parse", () => {
  assertEquals(parseTelegramOwnerIdAnswer("123456789"), 123456789);
  assertEquals(parseTelegramOwnerIdAnswer(" 0123 "), 123);
  for (const blank of ["", "   ", "0", "000", "abc", "123abc", "-5", "1.5"]) {
    assertEquals(parseTelegramOwnerIdAnswer(blank), undefined, blank);
  }
  assertEquals(parseTelegramOwnerIdAnswer("99999999999999999999"), undefined);
});
