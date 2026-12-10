/**
 * Prompts for a gateway preset or custom endpoint connection.
 *
 * @module dive/gateway_connection/preset
 */

import { Confirm, Input, Secret } from "@cliffy/prompt";
import { gatewayPackage } from "../../agent/providers/gateway_packages.ts";
import {
  type GatewayPreset,
  gatewayPresets,
} from "../../agent/providers/gateway_presets.ts";
import {
  isProviderOAuthConfig,
  type ProviderConnectionConfig,
  type ProviderConnections,
  type ProviderOAuthConfig,
  validModelId,
} from "../../core/model_connection_config.ts";
import {
  type EnteredCredentials,
  findPreviousConnection,
  type GatewayConnectionAnswer,
  placeDiveConnection,
  promptConnectionName,
  promptDeploymentSettings,
  type SettingsPrompt,
  validateEndpointURL,
} from "./shared.ts";

/** Where a preset or custom connection comes from. */
interface PresetConnectionSource {
  readonly presetId: string;
  readonly preset: GatewayPreset | undefined;
  readonly provider: string;
  readonly previous: ProviderConnectionConfig | undefined;
}

/** What the user chose for a preset or custom connection. */
interface PresetConnectionChoices {
  readonly packageName: string;
  readonly model: string;
  readonly settings: Readonly<Record<string, unknown>>;
  readonly oauth: ProviderOAuthConfig | undefined;
  /** The OAuth application configured in this prompt, if one was. */
  readonly enteredOAuth: ProviderOAuthConfig | undefined;
  readonly apiKey: string | undefined;
}

/** Prompt for a preset or custom connection and place it by the entry rule. */
export async function promptPresetAnswer(
  presetId: string,
  existing: ProviderConnections,
): Promise<GatewayConnectionAnswer> {
  const preset = gatewayPresets.get(presetId);
  const provider = await promptConnectionName(preset ? presetId : undefined);
  const previous = findPreviousConnection(existing, provider);
  const source = { presetId, preset, provider, previous };
  const choices = await promptPresetChoices(source);
  const placed = placeDiveConnection(existing, {
    name: provider,
    model: choices.model,
    connection: presetDraftConnection(source, choices),
    entryType: preset ? { catalogProvider: presetId } : {},
    entered: presetEnteredCredentials(choices),
  });
  return {
    provider: placed.provider,
    model: choices.model,
    connection: placed.connection,
  };
}

/** The credentials the user typed in a preset prompt, not its defaults. */
function presetEnteredCredentials(
  choices: PresetConnectionChoices,
): EnteredCredentials {
  return {
    ...(choices.apiKey && { apiKey: choices.apiKey }),
    ...(choices.enteredOAuth && { oauth: choices.enteredOAuth }),
  };
}

/** Ask for the transport, model, endpoint and credential of a preset connection. */
async function promptPresetChoices(
  source: PresetConnectionSource,
): Promise<PresetConnectionChoices> {
  const { presetId, preset, previous } = source;
  const packageName = preset
    ? previous?.package ?? preset.package
    : await promptModelTransport(previous);
  const model = await promptProviderModelId(previous);
  const baseURL = await promptPresetBaseURL(previous, preset, packageName);
  const settings = presetBaseSettings(previous, baseURL);
  await promptPresetEndpointSettings(presetId, baseURL, settings);
  const { oauth, entered } = await promptPresetOAuth(
    preset,
    settings,
    previous,
  );
  const apiKey = preset?.account === "chatgpt" || oauth
    ? undefined
    : await promptPresetApiKey();
  return { packageName, model, settings, oauth, enteredOAuth: entered, apiKey };
}

function promptModelTransport(
  previous: ProviderConnectionConfig | undefined,
): Promise<string> {
  return Input.prompt({
    message: "Model transport",
    default: previous?.package ?? "openai-compatible",
    validate: (value) =>
      !!gatewayPackage(value) || "Enter a supported Model transport.",
  });
}

function promptProviderModelId(
  previous: ProviderConnectionConfig | undefined,
): Promise<string> {
  return Input.prompt({
    message: "Model ID from the provider",
    default: previous?.model,
    validate: (value) => validModelId(value) || "Enter a model ID.",
  });
}

function promptPresetBaseURL(
  previous: ProviderConnectionConfig | undefined,
  preset: GatewayPreset | undefined,
  packageName: string,
): Promise<string> {
  const defaultURL = previous?.settings?.baseURL ?? previous?.endpoint;
  return Input.prompt({
    message: "API base URL (Enter for the provider default)",
    default: typeof defaultURL === "string" ? defaultURL : undefined,
    validate: (value) => {
      if (!value) {
        return (preset?.baseURL !== undefined ||
          !/^(?:@ai-sdk\/)?(?:openai|anthropic)-compatible/
            .test(packageName)) ||
          "Enter the API base URL.";
      }
      return validateEndpointURL(value);
    },
  });
}

function presetBaseSettings(
  previous: ProviderConnectionConfig | undefined,
  baseURL: string,
): Record<string, unknown> {
  const settings: Record<string, unknown> = { ...previous?.settings };
  if (baseURL) settings.baseURL = baseURL;
  return settings;
}

/**
 * Ask for the settings a preset needs to reach its endpoint: its location
 * when no base URL was entered, then any deployment settings.
 */
async function promptPresetEndpointSettings(
  presetId: string,
  baseURL: string,
  settings: Record<string, unknown>,
): Promise<void> {
  const promptLocation = baseURL
    ? undefined
    : endpointLocationPrompts.get(presetId);
  if (promptLocation) await promptLocation(settings);
  await promptDeploymentSettings(presetId, settings);
}

async function promptCloudflareGatewaySettings(
  settings: Record<string, unknown>,
) {
  for (
    const [key, label, env] of [
      ["accountId", "Cloudflare account ID", "CLOUDFLARE_ACCOUNT_ID"],
      ["gatewayId", "Cloudflare gateway ID", "CLOUDFLARE_GATEWAY_ID"],
    ]
  ) {
    settings[key] = await Input.prompt({
      message: label,
      default: typeof settings[key] === "string"
        ? settings[key] as string
        : Deno.env.get(env),
      validate: (value) => value.length > 0 || `Enter the ${label}.`,
    });
  }
}

async function promptAzureSettings(settings: Record<string, unknown>) {
  settings.resourceName = await Input.prompt({
    message: "Azure resource name",
    default: typeof settings.resourceName === "string"
      ? settings.resourceName
      : Deno.env.get("AZURE_RESOURCE_NAME"),
    validate: (value) => value.length > 0 || "Enter the Azure resource name.",
  });
}

async function promptGoogleVertexSettings(settings: Record<string, unknown>) {
  const project = await Input.prompt({
    message:
      "Google Cloud project (Enter for Express Mode or environment defaults)",
    default: typeof settings.project === "string"
      ? settings.project
      : Deno.env.get("GOOGLE_VERTEX_PROJECT"),
  });
  if (project) {
    settings.project = project;
    settings.location = await Input.prompt({
      message: "Google Cloud location",
      default: String(
        settings.location ?? Deno.env.get("GOOGLE_VERTEX_LOCATION") ??
          "global",
      ),
    });
  }
}

async function promptAmazonBedrockSettings(settings: Record<string, unknown>) {
  settings.region = await Input.prompt({
    message: "AWS region",
    default: String(
      settings.region ?? Deno.env.get("AWS_REGION") ?? "us-east-1",
    ),
  });
}

/** Settings a preset needs to locate its endpoint when no base URL is entered. */
const endpointLocationPrompts: ReadonlyMap<string, SettingsPrompt> = new Map([
  ["cloudflare-ai-gateway", promptCloudflareGatewaySettings],
  ["azure", promptAzureSettings],
  ["google-vertex", promptGoogleVertexSettings],
  ["amazon-bedrock", promptAmazonBedrockSettings],
]);

/** The HTTPS base URL that can host an OAuth device application, if any. */
function oauthApplicationBaseURL(
  preset: GatewayPreset | undefined,
  settings: Readonly<Record<string, unknown>>,
): string | undefined {
  const baseURL = settings.baseURL;
  return !preset?.account && typeof baseURL === "string" &&
      URL.parse(baseURL)?.protocol === "https:"
    ? baseURL
    : undefined;
}

/** The OAuth application a preset connection uses, and whether it was entered now. */
interface PresetOAuthChoice {
  readonly oauth: ProviderOAuthConfig | undefined;
  /** The application configured in this prompt, if one was. */
  readonly entered: ProviderOAuthConfig | undefined;
}

/**
 * Offer to configure an OAuth device application when the endpoint allows
 * one; otherwise keep the previous connection's application. Resolves with a
 * fresh wrapper so the caller's OAuth object is never probed as a thenable.
 */
async function promptPresetOAuth(
  preset: GatewayPreset | undefined,
  settings: Readonly<Record<string, unknown>>,
  previous: ProviderConnectionConfig | undefined,
): Promise<PresetOAuthChoice> {
  const previousOAuth = previous?.oauth;
  const baseURL = oauthApplicationBaseURL(preset, settings);
  const entered = baseURL && await promptOAuthApplicationChoice()
    ? await promptOAuthApplication(baseURL, previousOAuth)
    : undefined;
  return { oauth: entered ?? previousOAuth, entered };
}

function promptOAuthApplicationChoice(): Promise<boolean> {
  return Confirm.prompt({
    message: "Configure a registered OAuth device application?",
    default: false,
  });
}

async function promptOAuthApplication(
  baseURL: string,
  previous: ProviderOAuthConfig | undefined,
): Promise<ProviderOAuthConfig> {
  const oauth = {
    deviceUrl: await promptOAuthField(
      "Device authorization URL",
      previous?.deviceUrl,
    ),
    tokenUrl: await promptOAuthField("Token exchange URL", previous?.tokenUrl),
    clientId: await promptOAuthField(
      "Application client ID",
      previous?.clientId,
    ),
    scope: (await promptOAuthField("OAuth scopes", previous?.scope)) ||
      undefined,
    audience: new URL(baseURL).origin,
  };
  if (!isProviderOAuthConfig(oauth)) {
    throw new Error("Invalid OAuth application settings.");
  }
  return oauth;
}

function promptOAuthField(
  message: string,
  defaultValue: string | undefined,
): Promise<string> {
  return Input.prompt({ message, default: defaultValue });
}

function promptPresetApiKey(): Promise<string> {
  return Secret.prompt({
    message:
      "API key (Enter for existing, environment, cloud, or anonymous credentials)",
  });
}

/** The preset answers as a connection, before it is placed. */
function presetDraftConnection(
  source: PresetConnectionSource,
  choices: PresetConnectionChoices,
): ProviderConnectionConfig {
  const { preset } = source;
  const { packageName, model, settings, oauth, apiKey } = choices;
  return {
    model,
    package: packageName,
    ...presetAccountFields(preset, oauth),
    ...presetSettingsField(source, settings),
    ...(preset?.env && { env: preset.env }),
    ...(apiKey && { apiKey }),
  };
}

/** The account and sign-in fields a preset connection carries. */
function presetAccountFields(
  preset: GatewayPreset | undefined,
  oauth: ProviderOAuthConfig | undefined,
): Partial<ProviderConnectionConfig> {
  return {
    ...(preset?.account && { account: preset.account }),
    ...(preset?.account === "chatgpt"
      ? { oauth: undefined, apiKey: undefined }
      : oauth && { oauth, apiKey: undefined }),
  };
}

/** The settings field of a preset connection, if it has any settings. */
function presetSettingsField(
  source: PresetConnectionSource,
  settings: Readonly<Record<string, unknown>>,
): Partial<ProviderConnectionConfig> {
  const { presetId, preset, provider } = source;
  return {
    ...((Object.keys(settings).length > 0 ||
      (preset?.baseURL && provider !== presetId)) && {
      settings: {
        ...(provider !== presetId && preset?.baseURL &&
          { baseURL: preset.baseURL }),
        ...settings,
      },
    }),
  };
}
