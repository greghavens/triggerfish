/**
 * Provider names that `createProviderByName` dispatches to a dedicated
 * adapter instead of the shared gateway transport.
 *
 * @module
 */

/** Names with a dedicated adapter; a saved entry must not take one by accident. */
export const legacyProviders: ReadonlySet<string> = new Set([
  "anthropic",
  "fireworks",
  "google",
  "lmstudio",
  "ollama",
  "openai",
  "openrouter",
  "zai",
  "zenmux",
]);
