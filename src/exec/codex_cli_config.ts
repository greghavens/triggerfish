/** @module exec/codex_cli_config */

import { join } from "@std/path";
import { parse } from "@std/toml";
import type { CodingCliSelection } from "../core/coding_cli_selection.ts";

export class CodexCliConfigError extends Error {}

function table(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

async function readUserConfig() {
  const home = Deno.env.get("HOME") ?? Deno.env.get("USERPROFILE");
  const codexHome = Deno.env.get("CODEX_HOME") ??
    (home && join(home, ".codex"));
  if (!codexHome) return {};
  try {
    return parse(await Deno.readTextFile(join(codexHome, "config.toml")));
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return {};
    throw err;
  }
}

function endpoint(value: string): string {
  const url = URL.parse(value);
  if (
    !url || !["http:", "https:"].includes(url.protocol) || url.username ||
    url.password || url.search || url.hash
  ) {
    throw new CodexCliConfigError(
      "The configured Codex provider URL is unsupported.",
    );
  }
  return value;
}

function inlineTable(entries: Record<string, string>): string {
  return "{" +
    Object.entries(entries).map(([key, value]) =>
      `${JSON.stringify(key)}=${value}`
    ).join(",") + "}";
}

function forwardCredential(
  env: Record<string, string>,
  variable: unknown,
) {
  if (typeof variable !== "string" || !/^[a-z_][a-z_0-9]*$/i.test(variable)) return;
  const value = Deno.env.get(variable);
  if (!value) return;
  // The selected provider names its credential. Give the CLI a private alias
  // so the original variable cannot also change CLI startup or account selection.
  const alias = `TRIGGERFISH_CODEX_CREDENTIAL_${Object.keys(env).length}`;
  env[alias] = value;
  return alias;
}

function providerOverride(
  provider: Record<string, unknown>,
  env: Record<string, string>,
) {
  if (provider.auth || provider.gateway_oauth || provider.query_params) {
    throw new CodexCliConfigError(
      "The configured Codex backend requires unsupported authentication or request settings.",
    );
  }
  const values: Record<string, string> = Object.create(null);
  const bearerToken = typeof provider.experimental_bearer_token === "string"
    ? provider.experimental_bearer_token
    : undefined;
  const hasEnvironmentKey = forwardCredential(env, provider.env_key);
  if (
    provider.env_key !== undefined && !hasEnvironmentKey &&
    !bearerToken
  ) {
    throw new CodexCliConfigError(
      "The configured Codex backend's provider credential is unavailable.",
    );
  }
  for (
    const key of [
      "name",
      "base_url",
      "wire_api",
      "requires_openai_auth",
    ]
  ) {
    const value = provider[key];
    if (typeof value === "string" || typeof value === "boolean") {
      values[key] = JSON.stringify(
        key === "base_url" && typeof value === "string"
          ? endpoint(value)
          : value,
      );
    }
  }
  if (hasEnvironmentKey) values.env_key = JSON.stringify(hasEnvironmentKey);
  const headers: Record<string, string> = Object.create(null);
  for (
    const [name, value] of Object.entries(table(provider.env_http_headers))
  ) {
    const alias = forwardCredential(env, value);
    if (!alias) {
      throw new CodexCliConfigError("A configured Codex provider header is unavailable.");
    }
    headers[name] = JSON.stringify(alias);
  }
  for (const [name, value] of Object.entries(table(provider.http_headers))) {
    if (typeof value !== "string" || headers[name]) continue;
    const variable = `TRIGGERFISH_CODEX_HEADER_${Object.keys(env).length}`;
    env[variable] = value;
    headers[name] = JSON.stringify(variable);
  }
  if (Object.keys(headers).length) {
    values.env_http_headers = inlineTable(headers);
  }
  if (bearerToken && !hasEnvironmentKey) {
    env.TRIGGERFISH_CODEX_PROVIDER_TOKEN = bearerToken;
    values.env_key = '"TRIGGERFISH_CODEX_PROVIDER_TOKEN"';
  }
  return inlineTable(values);
}

/** Retain Codex's inference settings and account while starting an analysis-only session. */
export async function configureCodexCli(selection: CodingCliSelection) {
  const config = await readUserConfig();
  const env: Record<string, string> = Object.create(null);
  const backend = selection.backend ?? config.model_provider;
  const settings: Record<string, unknown> = {
    model: selection.model ?? config.model,
    model_provider: backend,
    model_reasoning_effort: selection.reasoning ??
      config.model_reasoning_effort,
    cli_auth_credentials_store: config.cli_auth_credentials_store,
    service_tier: config.service_tier,
  };
  for (const key of ["openai_base_url", "chatgpt_base_url"]) {
    const value = config[key];
    if (typeof value === "string") settings[key] = endpoint(value);
  }
  const overrides = Object.entries(settings).flatMap(([key, value]) =>
    typeof value === "string" ? ["-c", `${key}=${JSON.stringify(value)}`] : []
  );
  const providers = table(config.model_providers);
  if (typeof backend === "string" && Object.hasOwn(providers, backend)) {
    const provider = providerOverride(table(providers[backend]), env);
    overrides.push(
      "-c",
      "model_providers=" + inlineTable({ [backend]: provider }),
    );
  }
  return { overrides, env };
}
