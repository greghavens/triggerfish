/** @module cli/commands/authorize_connector */

import {
  beginDeviceGrant,
  finishDeviceGrant,
} from "../../agent/providers/gateway_oauth.ts";
import { loadConfigWithSecrets } from "../../core/config.ts";
import {
  hasOAuthAudience,
  isProviderOAuthConfig,
} from "../../core/model_connection_config.ts";
import { createKeychain } from "../../core/secrets/keychain/keychain.ts";
import { readGatewayToken, resolveConfigPath } from "../config/paths.ts";
import { runCodingCommand } from "./coding.ts";

export async function authorizeConnector(
  flags: Readonly<Record<string, string | boolean>>,
) {
  const id = flags.connector_id;
  const store = createKeychain();
  const config = await loadConfigWithSecrets(resolveConfigPath(), store);
  const servers = config.ok
    ? config.value.mcp?.servers ?? config.value.mcp_servers
    : undefined;
  const connector = typeof id === "string" && Object.hasOwn(servers ?? {}, id)
    ? servers?.[id]
    : undefined;
  if (
    typeof id !== "string" || connector?.transport !== "streamable_http" ||
    !connector.url || !isProviderOAuthConfig(connector.oauth) ||
    !hasOAuthAudience(connector.url, connector.oauth.audience)
  ) {
    console.error(
      "Choose a configured HTTP connector with a registered device application.",
    );
    Deno.exitCode = 2;
    return;
  }
  const signal = AbortSignal.timeout(5 * 60_000);
  try {
    const grant = await beginDeviceGrant(connector.oauth, signal);
    console.log(`Open ${grant.verificationUrl} and enter ${grant.userCode}.`);
    await finishDeviceGrant("mcp:" + id, connector.oauth, grant, store, signal);
    console.log("Connector account credential stored.");
    if (readGatewayToken()) {
      await runCodingCommand("reconnect_connector", flags);
    }
  } catch {
    console.error("Connector account authorization could not be completed.");
    Deno.exitCode = 1;
  }
}
