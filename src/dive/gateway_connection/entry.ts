/**
 * Entry point of the gateway connection prompt: choose a gateway, run the
 * preset or catalog flow, complete sign-in, and store the provider key.
 *
 * The local imports come first so dependencies are evaluated in the same
 * order as when this prompt was a single module.
 *
 * @module dive/gateway_connection/entry
 */

import { Confirm, Select } from "@cliffy/prompt";
import {
  type GatewayConnectionAnswer,
  keepAnswerIfConfirmed,
} from "./shared.ts";
import { promptCatalogConnection } from "./catalog.ts";
import { promptPresetAnswer } from "./preset.ts";
import { gatewayPresets } from "../../agent/providers/gateway_presets.ts";
import { signInChatGpt } from "../../agent/providers/chatgpt_account.ts";
import {
  beginDeviceGrant,
  finishDeviceGrant,
} from "../../agent/providers/gateway_oauth.ts";
import { createKeychain } from "../../core/secrets/keychain/keychain.ts";
import type { SecretStore } from "../../core/secrets/keychain/keychain.ts";
import type {
  ProviderConnectionConfig,
  ProviderConnections,
  ProviderOAuthConfig,
} from "../../core/model_connection_config.ts";

/**
 * Prompt for a model connection from the public catalog, a gateway preset or
 * a custom endpoint. Starts over from the first prompt whenever the chosen
 * flow is abandoned or the user rejects the finished connection.
 */
export async function promptGatewayConnection(
  existing: ProviderConnections = {},
): Promise<GatewayConnectionAnswer> {
  const presetId = await promptGatewayChoice();
  const answer = presetId === "catalog"
    ? await promptCatalogConnection(existing)
    : await completeGatewayConnection(
      await promptPresetAnswer(presetId, existing),
    );
  return answer ?? promptGatewayConnection(existing);
}

function promptGatewayChoice(): Promise<string> {
  return Select.prompt({
    message: "Gateway or provider",
    search: true,
    options: [
      { name: "Browse the public model catalog", value: "catalog" },
      ...[...gatewayPresets].map(([value, { label }]) => ({
        name: label,
        value,
      })).sort((a, b) => a.name.localeCompare(b.name)),
      { name: "Custom endpoint or Model transport", value: "custom" },
    ],
  });
}

/** Run the sign-in or verification step that the connection type calls for. */
function completeGatewayConnection(
  answer: GatewayConnectionAnswer,
): Promise<GatewayConnectionAnswer | undefined> {
  const { oauth, account } = answer.connection;
  if (oauth) return authorizeOAuthConnection(answer, oauth);
  if (account === "chatgpt") return completeChatGptConnection(answer);
  return keepAnswerIfConfirmed(answer);
}

async function authorizeOAuthConnection(
  answer: GatewayConnectionAnswer,
  oauth: ProviderOAuthConfig,
): Promise<GatewayConnectionAnswer | undefined> {
  if (!await promptAuthorizeNow()) return answer;
  const signal = AbortSignal.timeout(5 * 60_000);
  try {
    const grant = await beginDeviceGrant(oauth, signal);
    console.log(`Open ${grant.verificationUrl} and enter ${grant.userCode}.`);
    await finishDeviceGrant(
      answer.provider,
      oauth,
      grant,
      createKeychain(),
      signal,
    );
    return await keepAnswerIfConfirmed(answer);
  } catch {
    console.log(
      "  Authorization did not complete. You can sign in from Tidepool under Management → Models.",
    );
    return answer;
  }
}

function promptAuthorizeNow(): Promise<boolean> {
  return Confirm.prompt({
    message: "Authorize this provider now?",
    default: true,
  });
}

async function completeChatGptConnection(
  answer: GatewayConnectionAnswer,
): Promise<GatewayConnectionAnswer | undefined> {
  if (await promptChatGptSignIn()) {
    try {
      await signInChatGpt(
        answer.provider,
        logChatGptAuthorizationURL,
        createKeychain(),
        AbortSignal.timeout(5 * 60_000),
      );
    } catch {
      console.log(
        "  ChatGPT sign-in was not completed. You can sign in from Tidepool model management.",
      );
      return answer;
    }
  }
  return await keepAnswerIfConfirmed(answer);
}

function promptChatGptSignIn(): Promise<boolean> {
  return Confirm.prompt({
    message: "Continue with ChatGPT now?",
    default: true,
  });
}

function logChatGptAuthorizationURL(url: string): void {
  console.log(
    `Open this URL on this machine to authorize Triggerfish.\n${url}`,
  );
}

/**
 * Move a plaintext provider API key into the secret store and return the
 * connection with a `secret:` reference in its place.
 */
export async function storeGatewayConnection(
  answer: GatewayConnectionAnswer,
  store: SecretStore = createKeychain(),
): Promise<ProviderConnectionConfig> {
  const { connection } = answer;
  if (!connection.apiKey || connection.apiKey.startsWith("secret:")) {
    return connection;
  }
  const name = `provider:${answer.provider}:apiKey`;
  const saved = await store.setSecret(name, connection.apiKey);
  if (!saved.ok) throw new Error("Unable to store the provider key.");
  return { ...connection, apiKey: `secret:${name}` };
}
