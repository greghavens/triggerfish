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
  ProviderOAuthConfig,
} from "../../core/model_connection_config.ts";
import { createLogger } from "../../core/logger/logger.ts";
import {
  type ConnectionCandidate,
  isSingleInstanceConnection,
  resolveConnectionEntry,
} from "../../agent/providers/connection_entries.ts";
import {
  mergeEditedConnection,
  withoutCredentialSettings,
} from "../../agent/providers/connection_target.ts";

const log = createLogger("dive-gateway-connection");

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

/** Credentials the user typed in this prompt, as opposed to prompt defaults. */
export interface EnteredCredentials {
  readonly apiKey?: string;
  readonly oauth?: ProviderOAuthConfig;
}

/**
 * A dive connection before it is placed under a saved entry. Its prompt
 * defaults came from the saved entry named `name`, if one exists.
 */
export interface DiveConnectionDraft extends ConnectionCandidate {
  /** Provider type fields a renamed entry records to keep its transport. */
  readonly entryType: Partial<ProviderConnectionConfig>;
  /** Credentials typed in this prompt; the only ones that may move. */
  readonly entered: EnteredCredentials;
}

/** Where a dive connection is saved and the connection it is saved as. */
export interface PlacedDiveConnection {
  readonly provider: string;
  /** The saved entry this connection edits, if it edits one. */
  readonly previous: ProviderConnectionConfig | undefined;
  readonly connection: ProviderConnectionConfig;
}

/**
 * Place a dive connection by the same rule as the Tidepool guided connect:
 * an entry that already reaches the model at the same destination is edited;
 * any other model or URL becomes a new entry, named after the model when the
 * chosen name is taken, and no other entry is changed. An entry other than
 * the one the prompt defaults came from never receives that entry's
 * credentials.
 */
export function placeDiveConnection(
  existing: ProviderConnections,
  draft: DiveConnectionDraft,
): PlacedDiveConnection {
  const entry = isSingleInstanceConnection(draft.name)
    ? { name: draft.name, existing: true, renamed: false }
    : resolveConnectionEntry(existing, draft);
  const previous = entry.existing
    ? findPreviousConnection(existing, entry.name)
    : undefined;
  return {
    provider: entry.name,
    previous,
    connection: mergeEditedConnection(
      entry.name,
      previous,
      placedConnection(draft, entry.name, previous),
    ),
  };
}

/**
 * The connection fields saved for a draft. The entry the prompt defaults
 * came from takes the draft as answered, keeping its own default model; any
 * other entry gets the draft without the source entry's credentials.
 */
function placedConnection(
  draft: DiveConnectionDraft,
  placedName: string,
  previous: ProviderConnectionConfig | undefined,
): ProviderConnectionConfig {
  if (placedName !== draft.name) {
    log.info("Dive connection placed under another entry", {
      operation: "placeDiveConnection",
      source: draft.name,
      placed: placedName,
      existing: previous !== undefined,
      enteredKey: draft.entered.apiKey !== undefined,
    });
    return {
      ...otherEntryFields(draft, previous),
      ...enteredCredentialFields(draft.entered),
    };
  }
  return previous?.model
    ? { ...draft.connection, model: previous.model }
    : draft.connection;
}

/**
 * The draft without any credential material defaults may have copied from
 * the source entry: key, OAuth application, key variables and
 * credential-bearing settings.
 */
function withoutSourceCredentials(
  connection: ProviderConnectionConfig,
): ProviderConnectionConfig {
  const { apiKey: _key, oauth: _oauth, env: _env, ...fields } =
    withoutCredentialSettings(connection);
  return fields;
}

/**
 * Draft fields for an entry other than the source: a saved entry keeps its
 * own default model and credential settings; a new entry records its
 * provider type and the provider's own key variables.
 */
function otherEntryFields(
  draft: DiveConnectionDraft,
  previous: ProviderConnectionConfig | undefined,
): ProviderConnectionConfig {
  const fields = withoutSourceCredentials(draft.connection);
  if (!previous) {
    return {
      ...fields,
      ...draft.entryType,
      ...(draft.connection.env && { env: draft.connection.env }),
    };
  }
  const settings = { ...previous.settings, ...fields.settings };
  return {
    ...fields,
    ...(previous.model && { model: previous.model }),
    ...(Object.keys(settings).length > 0 && { settings }),
  };
}

/** The credential fields typed in this prompt, if any. */
function enteredCredentialFields(
  entered: EnteredCredentials,
): Partial<ProviderConnectionConfig> {
  return {
    ...(entered.oauth && { oauth: entered.oauth, apiKey: undefined }),
    ...(entered.apiKey && { apiKey: entered.apiKey }),
  };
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
