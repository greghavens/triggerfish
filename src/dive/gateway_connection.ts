/** @module dive/gateway_connection */

import { Confirm, Input, Secret, Select } from "@cliffy/prompt";
import { verifyGatewayConnection } from "../agent/providers/gateway.ts";
import {
  catalogConnection,
  catalogDefaultSettings,
  catalogDefaultURL,
  requiresGatewayBaseURL,
  validateCatalogCredentialReuse,
  catalogDeploymentFields,
  loadGatewayCatalog,
  resolveCatalogEndpoint,
} from "../agent/providers/gateway_catalog.ts";
import { gatewayPackage } from "../agent/providers/gateway_packages.ts";
import { gatewayPresets } from "../agent/providers/gateway_presets.ts";
import { signInChatGpt } from "../agent/providers/chatgpt_account.ts";
import {
  beginDeviceGrant,
  finishDeviceGrant,
} from "../agent/providers/gateway_oauth.ts";
import { createKeychain } from "../core/secrets/keychain/keychain.ts";
import type { SecretStore } from "../core/secrets/keychain/keychain.ts";
import { isModelProfileName } from "../core/model_profile_selection.ts";
import {
  isProviderOAuthConfig,
  type ProviderConnectionConfig,
  type ProviderConnections,
  validModelId,
} from "../core/model_connection_config.ts";

export interface GatewayConnectionAnswer {
  readonly provider: string;
  readonly model: string;
  readonly connection: ProviderConnectionConfig;
}

export async function promptGatewayConnection(
  existing: ProviderConnections = {},
): Promise<GatewayConnectionAnswer> {
  const presetId = await Select.prompt({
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
  if (presetId === "catalog") {
    const catalog = await promptCatalogConnection(existing);
    if (catalog) return catalog;
    return promptGatewayConnection(existing);
  }
  const preset = gatewayPresets.get(presetId);
  const provider = await Input.prompt({
    message: "Connection name",
    default: preset ? presetId : undefined,
    validate: (value) =>
      isModelProfileName(value) && value !== "triggerfish" ||
      "Enter a provider ID using letters, digits, dots, underscores or hyphens.",
  });
  const previous = Object.hasOwn(existing, provider)
    ? existing[provider]
    : undefined;
  const packageName = preset
    ? previous?.package ?? preset.package
    : await Input.prompt({
      message: "Model transport",
      default: previous?.package ?? "openai-compatible",
      validate: (value) =>
        !!gatewayPackage(value) || "Enter a supported Model transport.",
    });
  const model = await Input.prompt({
    message: "Model ID from the provider",
    default: previous?.model,
    validate: (value) => validModelId(value) || "Enter a model ID.",
  });
  const defaultURL = previous?.settings?.baseURL ?? previous?.endpoint;
  const baseURL = await Input.prompt({
    message: "API base URL (Enter for the provider default)",
    default: typeof defaultURL === "string" ? defaultURL : undefined,
    validate: (value) => {
      if (!value) {
        return (preset?.baseURL !== undefined ||
          !/^(?:@ai-sdk\/)?(?:openai|anthropic)-compatible/
            .test(packageName)) ||
          "Enter the API base URL.";
      }
      const url = URL.parse(value);
      return !!url && ["http:", "https:"].includes(url.protocol) &&
          !url.username && !url.password && !url.hash ||
        "Enter an HTTP or HTTPS URL without embedded credentials.";
    },
  });
  const settings: Record<string, unknown> = { ...previous?.settings };
  if (baseURL) settings.baseURL = baseURL;
  if (!baseURL && presetId === "cloudflare-ai-gateway") {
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
  if (!baseURL && presetId === "azure") {
    settings.resourceName = await Input.prompt({
      message: "Azure resource name",
      default: typeof settings.resourceName === "string"
        ? settings.resourceName
        : Deno.env.get("AZURE_RESOURCE_NAME"),
      validate: (value) => value.length > 0 || "Enter the Azure resource name.",
    });
  }
  if (!baseURL && presetId === "google-vertex") {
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
  if (!baseURL && presetId === "amazon-bedrock") {
    settings.region = await Input.prompt({
      message: "AWS region",
      default: String(
        settings.region ?? Deno.env.get("AWS_REGION") ?? "us-east-1",
      ),
    });
  }
  await promptDeploymentSettings(presetId, settings);
  let oauth = previous?.oauth;
  if (
    !preset?.account && typeof settings.baseURL === "string" &&
    URL.parse(settings.baseURL)?.protocol === "https:" && await Confirm.prompt({
      message: "Configure a registered OAuth device application?",
      default: false,
    })
  ) {
    oauth = {
      deviceUrl: await Input.prompt({
        message: "Device authorization URL",
        default: oauth?.deviceUrl,
      }),
      tokenUrl: await Input.prompt({
        message: "Token exchange URL",
        default: oauth?.tokenUrl,
      }),
      clientId: await Input.prompt({
        message: "Application client ID",
        default: oauth?.clientId,
      }),
      scope: (await Input.prompt({
        message: "OAuth scopes",
        default: oauth?.scope,
      })) || undefined,
      audience: new URL(settings.baseURL).origin,
    };
    if (!isProviderOAuthConfig(oauth)) {
      throw new Error("Invalid OAuth application settings.");
    }
  }
  const apiKey = preset?.account === "chatgpt" || oauth
    ? undefined
    : await Secret.prompt({
      message:
        "API key (Enter for existing, environment, cloud, or anonymous credentials)",
    });
  const connection: ProviderConnectionConfig = {
    ...previous,
    model,
    ...(previous?.model && previous.model !== model && {
      models: { [previous.model]: {}, ...previous.models },
    }),
    package: packageName,
    ...(preset?.account && { account: preset.account }),
    ...(preset?.account === "chatgpt"
      ? { oauth: undefined, apiKey: undefined }
      : oauth && { oauth, apiKey: undefined }),
    ...((Object.keys(settings).length > 0 ||
      (preset?.baseURL && provider !== presetId)) && {
      settings: {
        ...(provider !== presetId && preset?.baseURL &&
          { baseURL: preset.baseURL }),
        ...settings,
      },
    }),
    ...(preset?.env && { env: preset.env }),
    ...(apiKey && { apiKey }),
  };
  const answer = { provider, model, connection };
  if (connection.oauth) {
    if (
      await Confirm.prompt({
        message: "Authorize this provider now?",
        default: true,
      })
    ) {
      const signal = AbortSignal.timeout(5 * 60_000);
      try {
        const grant = await beginDeviceGrant(connection.oauth, signal);
        console.log(
          `Open ${grant.verificationUrl} and enter ${grant.userCode}.`,
        );
        await finishDeviceGrant(
          provider,
          connection.oauth,
          grant,
          createKeychain(),
          signal,
        );
        return await confirmGatewayConnection(answer)
          ? answer
          : promptGatewayConnection(existing);
      } catch {
        console.log(
          "  Authorization did not complete. You can sign in from Tidepool under Management → Models.",
        );
      }
    }
    return answer;
  }
  if (
    connection.account === "chatgpt" &&
    await Confirm.prompt({
      message: "Continue with ChatGPT now?",
      default: true,
    })
  ) {
    try {
      await signInChatGpt(
        provider,
        (url) =>
          console.log(
            `Open this URL on this machine to authorize Triggerfish.\n${url}`,
          ),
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
  return await confirmGatewayConnection(answer)
    ? answer
    : promptGatewayConnection(existing);
}

async function promptCatalogConnection(
  existing: ProviderConnections,
): Promise<GatewayConnectionAnswer | undefined> {
  let catalog;
  try {
    catalog = await loadGatewayCatalog();
  } catch {
    console.log(
      "  The public model catalog is unavailable. Select a preset or enter an endpoint.",
    );
    return;
  }
  if (!catalog.size) return;
  const id = await Select.prompt({
    message: "Catalog provider",
    search: true,
    options: [...catalog.values()].sort((a, b) =>
      a.label.localeCompare(b.label)
    ).map((
      { id, label },
    ) => ({
      name: `${label} (${id})`,
      value: id,
    })),
  });
  const available = catalog.get(id)!;
  const model = await Select.prompt({
    message: "Catalog model",
    search: true,
    options: [...available.models.values()].sort((a, b) =>
      a.label.localeCompare(b.label)
    )
      .map(({ id, label }) => ({
        name: `${label} (${id})`,
        value: id,
      })),
  });
  const catalogModel = available.models.get(model)!;
  const { route, endpointTemplate } = catalogModel;
  const provider = await Input.prompt({
    message: "Connection name",
    default: id,
    validate: (value) =>
      isModelProfileName(value) && value !== "triggerfish" ||
      "Enter a provider ID using letters, digits, dots, underscores or hyphens.",
  });
  const previous = Object.hasOwn(existing, provider)
    ? existing[provider]
    : undefined;
  const settings: Record<string, unknown> = {
    ...catalogDefaultSettings(id),
    ...previous?.settings,
  };
  if (id === "gitlab" || id === "sap-ai-core" || id === "watsonx") {
    await promptDeploymentSettings(id, settings);
  } else {
    for (const { key, label } of catalogDeploymentFields(id)) {
      const value = await Input.prompt({
        message: label + " (Enter for deployment defaults)",
        default: typeof settings[key] === "string"
          ? settings[key] as string
          : undefined,
      });
      if (value) settings[key] = value;
    }
  }
  const defaultURL = typeof route.settings?.baseURL === "string"
    ? route.settings.baseURL
    : resolveCatalogEndpoint(id, endpointTemplate, settings);
  let endpoint: string | undefined;
  const official = catalogDefaultURL(id);
  const needsEndpoint = endpointTemplate || requiresGatewayBaseURL(route.package!);
  if (needsEndpoint && (!official || defaultURL && new URL(defaultURL).origin !== new URL(official).origin)) {
    endpoint = await Input.prompt({
      message: "API base URL for your deployment",
      default: defaultURL,
      validate: (value) => {
        const url = URL.parse(value);
        return !!url && ["https:", "http:"].includes(url.protocol) &&
            !url.username && !url.password && !url.hash ||
          "Enter an HTTP or HTTPS URL without embedded credentials.";
      },
    });
  }
  const selected = catalogConnection(
    available,
    catalogModel,
    endpoint,
    settings,
  );
  const destination = selected.models?.[model]?.settings?.baseURL;
  if (destination && !endpoint) console.log(`  API base URL: ${destination}`);
  const apiKey = await Secret.prompt({
    message: "API key (Enter for existing, cloud, or anonymous credentials)",
  });
  const answer: GatewayConnectionAnswer = {
    provider,
    model,
    connection: {
      ...previous,
      model,
      catalogProvider: selected.catalogProvider,
      env: selected.env,
      settings: selected.settings,
      models: {
        ...(previous?.model && { [previous.model]: {} }),
        ...previous?.models,
        ...selected.models,
      },
      ...(apiKey && { apiKey }),
    },
  };
  validateCatalogCredentialReuse(provider, previous, answer.connection, model, !!apiKey);
  return await confirmGatewayConnection(answer) ? answer : undefined;
}

async function promptDeploymentSettings(
  id: string,
  settings: Record<string, unknown>,
) {
  if (id === "watsonx") {
    settings.projectId = await Input.prompt({
      message: "IBM watsonx project ID",
      default: String(
        settings.projectId ?? Deno.env.get("WATSONX_AI_PROJECT_ID") ?? "",
      ),
      validate: (value) => !!value.trim() || "Enter a project ID.",
    });
  }
  if (id === "sap-ai-core") {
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
  if (id === "gitlab") {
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
}

async function confirmGatewayConnection(
  answer: GatewayConnectionAnswer,
): Promise<boolean> {
  if (
    !await Confirm.prompt({
      message: "Send a small test request?",
      default: true,
    })
  ) return true;
  const { provider, model, connection } = answer;
  try {
    const current = connection.apiKey;
    const stored = current?.startsWith("secret:")
      ? await createKeychain().getSecret(current.slice(7))
      : undefined;
    await verifyGatewayConnection(provider, model, {
      ...connection,
      apiKey: stored?.ok
        ? stored.value
        : current?.startsWith("secret:")
        ? undefined
        : current,
    });
    console.log("  ✓ Model connection verified.");
    return true;
  } catch {
    console.log(
      "  Model verification failed. Check the model ID, endpoint, and credentials.",
    );
    return await Confirm.prompt({
      message: "Keep this connection anyway?",
      default: false,
    });
  }
}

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
