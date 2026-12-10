/** @module gateway/startup/retired_copilot */

import { isDeepStrictEqual } from "node:util";
import { providerOAuthSecretName } from "../../agent/providers/gateway_oauth.ts";
import { loadConfig } from "../../core/config.ts";
import { writeConfigYaml } from "../../core/config_io.ts";
import { retiredCopilotConnection } from "../../core/model_connection_config.ts";
import type { SecretStore } from "../../core/secrets/keychain/keychain.ts";

/** Retire only legacy SDK accounts. Keep route selections fail-closed until the owner replaces them. */
export async function retireCopilotAccounts(
  path: string,
  secrets: SecretStore,
  allowed = () => true,
) {
  const before = Deno.readTextFileSync(path);
  const raw = loadConfig(path);
  if (!raw.ok || !raw.value.models.providers) return;
  const providers = { ...raw.value.models.providers };
  const obsolete = new Set<string>();
  let changed = false;
  for (const [name, connection] of Object.entries(providers)) {
    if (connection.account !== "copilot") continue;
    const retired = retiredCopilotConnection(connection);
    if (isDeepStrictEqual(connection, retired)) continue;
    changed = true;
    providers[name] = retired;
    const prefix = `secret:provider:${name}:apiKey`;
    if (
      connection.apiKey === prefix ||
      (typeof connection.apiKey === "string" &&
        connection.apiKey.startsWith(prefix + ":"))
    ) {
      obsolete.add(connection.apiKey.slice(7));
    }
    if (connection.oauth) {
      obsolete.add(providerOAuthSecretName(name, connection.oauth));
    }
  }
  if (!changed) return;
  const next = { ...raw.value, models: { ...raw.value.models, providers } };
  const serialized = JSON.stringify(next);
  const current = () => allowed() && Deno.readTextFileSync(path) === before;
  // Retain the old binding in YAML until its owned keychain entries have been
  // removed. An interruption or keychain failure can then retry at next boot.
  for (const key of obsolete) {
    if (serialized.includes(JSON.stringify("secret:" + key))) continue;
    if (!current()) throw new Error("Configuration changed during migration.");
    const deleted = await secrets.deleteSecret(key);
    if (!deleted.ok) {
      // Retrying a partially completed cleanup can encounter an absent entry.
      const missing = deleted.error.startsWith(`Secret '${key}' not found`) ||
        deleted.error.endsWith(
          "The specified item could not be found in the keychain.",
        ) ||
        deleted.error.endsWith("Command 'secret-tool' failed with exit code 1");
      if (!missing || (await secrets.getSecret(key)).ok) {
        throw new Error("Could not remove the retired credential.");
      }
    }
  }
  const saved = await writeConfigYaml(path, next, current);
  if (!saved.ok) throw new Error("Could not save the retired connections.");
}
