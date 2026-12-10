/**
 * Store wizard-collected secrets in the OS keychain.
 *
 * @module
 */

import { createKeychain } from "../../core/secrets/keychain/keychain.ts";
import type { SecretStore } from "../../core/secrets/keychain/keychain.ts";
import { storeGatewayConnection } from "../gateway_connection/mod.ts";
import type { WizardAnswers } from "./wizard_types.ts";

/**
 * Store all collected API keys and tokens in the OS keychain.
 *
 * Uses the canonical key names that match the `secret:` references
 * written into triggerfish.yaml by `generateConfig()`.
 *
 * @param answers - Wizard answers containing plaintext secret values
 * @param store - Secret store to write to (defaults to OS keychain)
 * @returns Array of canonical keys that were stored
 */
export async function storeWizardSecrets(
  answers: WizardAnswers,
  store?: SecretStore,
): Promise<string[]> {
  const s = store ?? createKeychain();
  const stored: string[] = [];

  // Triggerfish Gateway license key
  if (answers.provider === "triggerfish" && answers.licenseKey.length > 0) {
    const key = "cloud:licenseKey";
    await s.setSecret(key, answers.licenseKey);
    stored.push(key);
  }

  const connections = {
    ...answers.additionalProviders,
    ...(answers.providerConnection &&
      { [answers.provider]: answers.providerConnection }),
  };
  for (const [provider, connection] of Object.entries(connections)) {
    const saved = await storeGatewayConnection({
      provider,
      model: connection.model ?? "",
      connection,
    }, s);
    if (saved.apiKey !== connection.apiKey) {
      stored.push(`provider:${provider}:apiKey`);
    }
  }

  // Provider API key
  if (
    !answers.providerConnection &&
    answers.apiKey.length > 0 &&
    answers.provider !== "ollama" &&
    answers.provider !== "lmstudio" &&
    answers.provider !== "triggerfish"
  ) {
    const key = `provider:${answers.provider}:apiKey`;
    await s.setSecret(key, answers.apiKey);
    stored.push(key);
  }

  // Telegram bot token
  if (answers.telegramBotToken.length > 0) {
    const key = "telegram:botToken";
    await s.setSecret(key, answers.telegramBotToken);
    stored.push(key);
  }

  // Discord bot token
  if (answers.discordBotToken.length > 0) {
    const key = "discord:botToken";
    await s.setSecret(key, answers.discordBotToken);
    stored.push(key);
  }

  // Google Chat credentials
  if (answers.googlechatCredentialsRef.length > 0) {
    const key = "googlechat:credentials";
    await s.setSecret(key, answers.googlechatCredentialsRef);
    stored.push(key);
  }

  // Brave Search API key
  if (answers.searchProvider === "brave" && answers.searchApiKey.length > 0) {
    const key = "web:search:apiKey";
    await s.setSecret(key, answers.searchApiKey);
    stored.push(key);
  }

  return stored;
}
