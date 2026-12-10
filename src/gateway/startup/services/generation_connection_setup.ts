/**
 * Manages generation provider setup and model discovery.
 *
 * @module
 */

import {
  discoverHunyuan3D,
  listGenerationModels,
} from "../../../agent/providers/generation.ts";
import { loadConfigSnapshotWithSecrets } from "../../../core/config.ts";
import { readConfigYaml, writeConfigYaml } from "../../../core/config_io.ts";
import {
  generationEndpoint,
  HUNYUAN3D_DEFAULT_URL,
  loopbackGenerationEndpoint,
  MESHY_TASK_ENDPOINT,
  OPENAI_IMAGE_ENDPOINT,
  TENCENT_HUNYUAN_MODELS,
  TENCENT_HUNYUAN_REGIONS,
  validateGenerationConnections,
} from "../../../core/generation_config.ts";
import type { SecretStore } from "../../../core/secrets/keychain/keychain.ts";

const purposes = ["image_generation", "mesh_generation"] as const;
type GenerationPurpose = typeof purposes[number];

export const generationPresets = {
  image_generation: [
    {
      id: "vllm-omni",
      label: "vLLM-Omni",
      endpoint: "http://127.0.0.1:8000/v1",
      discoverModels: true,
    },
    {
      id: "openai",
      label: "OpenAI API",
      endpoint: "https://api.openai.com/v1",
      discoverModels: true,
    },
    {
      id: "custom-image",
      label: "Custom OpenAI-compatible endpoint",
      discoverModels: true,
    },
  ],
  mesh_generation: [
    { id: "meshy", label: "Meshy", discoverModels: true },
    {
      id: "hunyuan3d",
      label: "Hunyuan3D (Local)",
      endpoint: HUNYUAN3D_DEFAULT_URL,
      discoverModels: true,
    },
    {
      id: "tencent-hunyuan",
      label: "Tencent Hunyuan 3D (Cloud)",
      discoverModels: true,
      regions: TENCENT_HUNYUAN_REGIONS,
    },
    { id: "custom-glb", label: "Custom GLB endpoint", discoverModels: true },
  ],
} as const;

export function isGenerationPurpose(
  value: unknown,
): value is GenerationPurpose {
  return value === "image_generation" || value === "mesh_generation";
}

function connectionAt(models: unknown, purpose: typeof purposes[number]) {
  const value = (models as Record<string, unknown> | undefined)?.[purpose];
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function publicConnection(connection: Record<string, unknown>) {
  return {
    model: connection.model,
    endpoint: generationEndpoint(connection.endpoint)?.href,
    protocol: connection.protocol,
    classification: connection.classification,
    hasApiKey: typeof connection.apiKey === "string",
    region: connection.region,
    hasTencentCredentials: typeof connection.secretId === "string" &&
      typeof connection.secretKey === "string",
  };
}

export function generationSetupStatus(path: string) {
  const stored = readConfigYaml(path);
  if (!stored.ok) return {};
  return Object.fromEntries(purposes.flatMap((purpose) => {
    const connection = connectionAt(stored.value.models, purpose);
    return connection &&
        !validateGenerationConnections({ [purpose]: connection })
      ? [[purpose, publicConnection(connection)]]
      : [];
  }));
}

function endpointFor(
  purpose: typeof purposes[number],
  connection: Record<string, unknown>,
): string | undefined {
  if (
    purpose === "mesh_generation" &&
    (connection.protocol ?? "meshy") === "meshy"
  ) {
    return MESHY_TASK_ENDPOINT;
  }
  if (purpose === "image_generation" && connection.endpoint === undefined) {
    return OPENAI_IMAGE_ENDPOINT;
  }
  return generationEndpoint(connection.endpoint)?.href;
}

function setupConnection(
  purpose: GenerationPurpose,
  request: Record<string, unknown>,
): { connection: Record<string, unknown>; inventory?: URL } {
  const preset = generationPresets[purpose].find(({ id }) =>
    id === request.provider
  );
  if (!preset) {
    throw new Error("Choose a provider that supports the selected purpose.");
  }
  const supplied = typeof request.baseURL === "string"
    ? request.baseURL.trim()
    : "";
  if (preset.id === "meshy") {
    if (supplied) throw new Error("Meshy uses its provider endpoint.");
    return { connection: { protocol: "meshy" } };
  }
  if (preset.id === "tencent-hunyuan") {
    if (supplied) {
      throw new Error("Tencent Hunyuan 3D uses its provider endpoint.");
    }
    return { connection: { protocol: preset.id, region: request.region } };
  }
  if (preset.id === "hunyuan3d") {
    const endpoint = loopbackGenerationEndpoint(supplied || preset.endpoint);
    if (
      !endpoint || !["/", "/generate", "/generate/"].includes(endpoint.pathname)
    ) {
      throw new Error(
        "Enter the loopback HTTP URL of the local Hunyuan3D server.",
      );
    }
    endpoint.pathname = "/generate";
    return { connection: { protocol: preset.id, endpoint: endpoint.href } };
  }
  const endpoint = generationEndpoint(
    supplied || ("endpoint" in preset ? preset.endpoint : undefined),
  );
  if (!endpoint) throw new Error("Enter an HTTPS or loopback HTTP endpoint.");
  if (purpose === "mesh_generation") {
    return {
      connection: { protocol: "glb", endpoint: endpoint.href },
      inventory: new URL("/v1/models", endpoint),
    };
  }
  const base = endpoint.pathname.replace(/\/$/, "").replace(
    /\/images\/generations$/,
    "",
  ) || "/v1";
  endpoint.pathname = base + "/images/generations";
  const inventory = new URL(endpoint.href);
  inventory.pathname = base + "/models";
  return { connection: { endpoint: endpoint.href }, inventory };
}

function credential(
  saved: Record<string, unknown> | undefined,
  purpose: GenerationPurpose,
  connection: Record<string, unknown>,
  request: Record<string, unknown>,
): string | undefined {
  const supplied = typeof request.apiKey === "string"
    ? request.apiKey.trim()
    : "";
  if (supplied) {
    if (!/^[!-~]{1,4096}$/.test(supplied)) {
      throw new Error("Enter a valid API key.");
    }
    return supplied;
  }
  if (!saved || typeof saved.apiKey !== "string") return;
  const target = endpointFor(purpose, connection);
  if (
    target && target === endpointFor(purpose, saved) &&
    (saved.protocol ?? "meshy") === (connection.protocol ?? "meshy")
  ) {
    return saved.apiKey;
  }
}

export async function discoverGenerationModels(
  path: string,
  purpose: GenerationPurpose,
  request: Record<string, unknown>,
  secrets: SecretStore,
  current: () => boolean,
  signal: AbortSignal,
) {
  const { connection, inventory } = setupConnection(purpose, request);
  if (connection.protocol === "tencent-hunyuan") {
    return TENCENT_HUNYUAN_MODELS.map((id) => ({
      id,
      label: `Hunyuan 3D ${id}`,
    }));
  }
  if (!inventory && connection.protocol !== "hunyuan3d") {
    // Meshy documents model IDs for its shared service instead of a running
    // model inventory. Keep manual entry available for additional versions.
    return ["latest", "meshy-7.5", "meshy-7.1", "meshy-t2.5", "meshy-t2"]
      .map((id) => ({ id, label: id }));
  }
  const stored = await loadConfigSnapshotWithSecrets(path, secrets);
  const saved = stored.ok
    ? connectionAt(stored.value.config.models, purpose)
    : undefined;
  const key = credential(saved, purpose, connection, request);
  return inventory
    ? await listGenerationModels(inventory, purpose, key, signal, current)
    : await discoverHunyuan3D(
      new URL(connection.endpoint as string),
      key,
      signal,
      current,
    );
}

function configSource(path: string): string {
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(
    Deno.readFileSync(path),
  );
}

function tencentCredentials(
  connection: Record<string, unknown>,
  saved: Record<string, unknown> | undefined,
  request: Record<string, unknown>,
): [string, string][] {
  const fields = ["secretId", "secretKey"] as const;
  const entered = fields.flatMap((field): [string, string][] => {
    const value = request[field];
    return typeof value === "string" && value.trim()
      ? [[field, value.trim()]]
      : [];
  });
  if (entered.length) {
    if (
      entered.length !== fields.length ||
      entered.some(([, value]) => value.startsWith("secret:"))
    ) {
      throw new Error(
        "Enter both Tencent Cloud credentials to replace the saved pair.",
      );
    }
    Object.assign(connection, Object.fromEntries(entered));
  } else if (saved?.protocol === "tencent-hunyuan") {
    for (const field of fields) connection[field] = saved[field];
  }
  return entered;
}

/** Save the selected generation role while preserving the chat connection. */
export async function saveGenerationConnection(
  path: string,
  request: Record<string, unknown>,
  secrets: SecretStore,
  current: () => boolean,
) {
  const purpose = request.purpose;
  if (purpose !== "image_generation" && purpose !== "mesh_generation") {
    return { ok: false as const, error: "Choose image or mesh generation." };
  }

  const snapshot = await loadConfigSnapshotWithSecrets(path, secrets);
  const raw = readConfigYaml(path);
  if (
    !snapshot.ok || !raw.ok || !current() ||
    snapshot.value.source !== configSource(path)
  ) {
    return {
      ok: false as const,
      error: "The configuration changed. Reopen Connect and try again.",
    };
  }
  const saved = connectionAt(raw.value.models, purpose);
  const entered = typeof request.apiKey === "string"
    ? request.apiKey.trim()
    : "";
  const { connection } = setupConnection(purpose, request);
  connection.model = typeof request.model === "string"
    ? request.model.trim()
    : undefined;
  connection.classification = request.classification ?? "PUBLIC";
  let stagedCredentials: [string, string][];
  if (connection.protocol === "tencent-hunyuan") {
    stagedCredentials = tencentCredentials(connection, saved, request);
  } else {
    const key = credential(saved, purpose, connection, request);
    if (key !== undefined) connection.apiKey = key;
    stagedCredentials = entered ? [["apiKey", entered]] : [];
  }
  const invalid = validateGenerationConnections({ [purpose]: connection });
  if (invalid) return { ok: false as const, error: invalid };
  if (connection.protocol === "hunyuan3d") {
    const resolved = connectionAt(snapshot.value.config.models, purpose);
    await discoverHunyuan3D(
      new URL(connection.endpoint as string),
      credential(resolved, purpose, connection, request),
      new AbortController().signal,
      current,
    );
  }

  const stagedKeys: string[] = [];
  let committed = false;
  try {
    for (const [field, value] of stagedCredentials) {
      const key = `generation:${purpose}:${crypto.randomUUID()}`;
      if (!(await secrets.setSecret(key, value)).ok) {
        return {
          ok: false as const,
          error: "Could not store the generation credentials.",
        };
      }
      stagedKeys.push(key);
      connection[field] = `secret:${key}`;
    }
    const next = {
      ...raw.value,
      models: {
        ...raw.value.models as Record<string, unknown>,
        [purpose]: Object.fromEntries(
          Object.entries(connection).filter(([, value]) => value !== undefined),
        ),
      },
    };
    const written = await writeConfigYaml(
      path,
      next,
      () => current() && snapshot.value.source === configSource(path),
    );
    if (!written.ok) {
      return {
        ok: false as const,
        error:
          "Could not save the generation connection. Check for another configuration edit and try again.",
      };
    }
    committed = true;
    const retained = JSON.stringify(next);
    for (
      const reference of new Set([
        saved?.apiKey,
        saved?.secretKey,
        saved?.secretId,
      ])
    ) {
      if (
        typeof reference === "string" &&
        reference.startsWith(`secret:generation:${purpose}:`) &&
        !retained.includes(JSON.stringify(reference))
      ) {
        const removed = await secrets.deleteSecret(
          reference.slice("secret:".length),
        );
        if (!removed.ok) {
          return {
            ok: false as const,
            error:
              "The connection was saved, but the previous credential could not be removed.",
          };
        }
      }
    }
    return {
      ok: true as const,
      value: { purpose, connection: publicConnection(connection) },
    };
  } finally {
    if (!committed) {
      await Promise.all(stagedKeys.map((key) => secrets.deleteSecret(key)));
    }
  }
}
