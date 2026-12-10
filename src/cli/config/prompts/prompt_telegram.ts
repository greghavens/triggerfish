/**
 * Interactive prompt for Telegram channel configuration.
 * @module
 */

import { Input, Select } from "@cliffy/prompt";

/**
 * Parse a setup-prompt answer for the Telegram owner id.
 *
 * Only a positive, safe integer of plain digits is an id. A blank or invalid
 * answer returns undefined so ownerId is left unset (no owner, and the
 * gateway's missing-owner warning fires) instead of writing 0.
 */
export function parseTelegramOwnerIdAnswer(answer: string): number | undefined {
  const trimmed = answer.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const id = Number(trimmed);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

/** Prompt for Telegram bot token, owner ID, and classification. */
export async function promptTelegramConfig(): Promise<Record<string, unknown>> {
  const botToken = await Input.prompt({
    message: "Bot token (from @BotFather)",
  });

  const ownerId = await Input.prompt({
    message:
      "Your Telegram user ID (numeric, message @getmyid_bot for your ID number)",
  });

  const classification = await Select.prompt({
    message: "Classification level",
    options: ["INTERNAL", "PUBLIC", "CONFIDENTIAL", "RESTRICTED"],
    default: "INTERNAL",
  });

  const parsedOwnerId = parseTelegramOwnerIdAnswer(ownerId);
  return {
    botToken,
    ...(parsedOwnerId !== undefined && { ownerId: parsedOwnerId }),
    classification,
  };
}
