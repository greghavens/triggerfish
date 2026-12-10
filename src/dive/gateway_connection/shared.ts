/**
 * Pieces shared by the preset and catalog gateway connection prompts: the
 * answer type, connection naming, endpoint validation, the deployment
 * settings prompts and the optional test request.
 *
 * @module dive/gateway_connection/shared
 */

import { Confirm, Input } from "@cliffy/prompt";
import { verifyGatewayConnection } from "../../agent/providers/gateway.ts";
import { createKeychain } from "../../core/secrets/keychain/keychain.ts";
import type { SecretStore } from "../../core/secrets/keychain/keychain.ts";
import { isModelProfileName } from "../../core/model_profile_selection.ts";
import type {
  ProviderConnectionConfig,
  ProviderConnections,
} from "../../core/model_connection_config.ts";

/** A named provider connection chosen in the gateway connection prompt. */
export interface GatewayConnectionAnswer {
  readonly provider: string;
  readonly model: string;
  readonly connection: ProviderConnectionConfig;
}

/** Prompts that fill in provider settings in place. */
export type SettingsPrompt = (
  settings: Record<string, unknown>,
) => Promise<void>;

/** The result of reading a stored secret. */
type StoredSecret = Awaited<ReturnType<SecretStore["getSecret"]>>;

export function promptConnectionName(
  defaultName: string | undefined,
): Promise<string> {
  return Input.prompt({
    message: "Connection name",
    default: defaultName,
    validate: (value) =>
      isModelProfileName(value) && value !== "triggerfish" ||
      "Enter a provider ID using letters, digits, dots, underscores or hyphens.",
  });
}

export function findPreviousConnection(
  existing: ProviderConnections,
  provider: string,
): ProviderConnectionConfig | undefined {
  return Object.hasOwn(existing, provider) ? existing[provider] : undefined;
}

export function validateEndpointURL(value: string): true | string {
  const url = URL.parse(value);
  return !!url && ["http:", "https:"].includes(url.protocol) &&
      !url.username && !url.password && !url.hash ||
    "Enter an HTTP or HTTPS URL without embedded credentials.";
}

/** Keep the answer if the user confirms it, or discard it to start over. */
export async function keepAnswerIfConfirmed(
  answer: GatewayConnectionAnswer,
): Promise<GatewayConnectionAnswer | undefined> {
  return await confirmGatewayConnection(answer) ? answer : undefined;
}

/** Ask for the deployment settings of providers that need them. */
export function promptDeploymentSettings(
  id: string,
  settings: Record<string, unknown>,
): Promise<void> {
  return deploymentSettingPrompts.get(id)?.(settings) ?? Promise.resolve();
}

async function promptWatsonxSettings(settings: Record<string, unknown>) {
  settings.projectId = await Input.prompt({
    message: "IBM watsonx project ID",
    default: String(
      settings.projectId ?? Deno.env.get("WATSONX_AI_PROJECT_ID") ?? "",
    ),
    validate: (value) => !!value.trim() || "Enter a project ID.",
  });
}

async function promptSapAiCoreSettings(settings: Record<string, unknown>) {
  const resourceGroup = await Input.prompt({
    message: "SAP AI Core resource group",
    default: String(settings.resourceGroup ?? "default"),
  });
  const deploymentId = await Input.prompt({
    message: "SAP deployment ID (Enter for automatic discovery)",
    default: String(settings.deploymentId ?? ""),
  });
  if (resourceGroup) settings.resourceGroup = resourceGroup;
  if (deploymentId) settings.deploymentId = deploymentId;
}

async function promptGitLabSettings(settings: Record<string, unknown>) {
  settings.instanceUrl = await Input.prompt({
    message: "GitLab instance URL",
    default: String(settings.instanceUrl ?? "https://gitlab.com"),
    validate: (value) => {
      const url = URL.parse(value);
      return !!url && url.protocol === "https:" && !url.username &&
          !url.password && !url.hash ||
        "Enter an HTTPS GitLab instance URL.";
    },
  });
}

/** Providers whose deployments need settings beyond the endpoint. */
export const deploymentSettingPrompts: ReadonlyMap<string, SettingsPrompt> =
  new Map([
    ["watsonx", promptWatsonxSettings],
    ["sap-ai-core", promptSapAiCoreSettings],
    ["gitlab", promptGitLabSettings],
  ]);

async function confirmGatewayConnection(
  answer: GatewayConnectionAnswer,
): Promise<boolean> {
  if (!await promptTestRequest()) return true;
  const { provider, model, connection } = answer;
  try {
    const current = connection.apiKey;
    const stored = current?.startsWith("secret:")
      ? await createKeychain().getSecret(current.slice(7))
      : undefined;
    await verifyGatewayConnection(provider, model, {
      ...connection,
      apiKey: verificationApiKey(current, stored),
    });
    console.log("  ✓ Model connection verified.");
    return true;
  } catch {
    console.log(
      "  Model verification failed. Check the model ID, endpoint, and credentials.",
    );
    return await promptKeepUnverifiedConnection();
  }
}

function promptTestRequest(): Promise<boolean> {
  return Confirm.prompt({
    message: "Send a small test request?",
    default: true,
  });
}

/** The plaintext key for a test request: never a raw `secret:` reference. */
function verificationApiKey(
  current: string | undefined,
  stored: StoredSecret | undefined,
): string | undefined {
  return stored?.ok
    ? stored.value
    : current?.startsWith("secret:")
    ? undefined
    : current;
}

function promptKeepUnverifiedConnection(): Promise<boolean> {
  return Confirm.prompt({
    message: "Keep this connection anyway?",
    default: false,
  });
}
