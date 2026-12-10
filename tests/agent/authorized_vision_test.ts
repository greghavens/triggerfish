/**
 * Browser and image descriptions pick the vision provider when they run, so
 * a config reload that changes `models.vision` reaches the next description
 * without a restart.
 */
import { assertEquals } from "@std/assert";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import { describeAuthorizedPage } from "../../src/agent/dispatch/authorized_vision.ts";
import type { OrchestratorConfig } from "../../src/agent/orchestrator/orchestrator_types.ts";
import type { LlmProvider } from "../../src/core/types/llm.ts";
import {
  type ChannelId,
  createSession,
  type UserId,
} from "../../src/core/types/session.ts";

/** A provider that answers every completion with its own name. */
function namedProvider(name: string): LlmProvider {
  return {
    name,
    model: name,
    supportsStreaming: false,
    complete: () =>
      Promise.resolve({
        content: name,
        toolCalls: [],
        usage: { inputTokens: 1, outputTokens: 1 },
      }),
  } as unknown as LlmProvider;
}

Deno.test("describeAuthorizedPage uses the vision provider current when it runs", async () => {
  const registry = createProviderRegistry();
  registry.register(namedProvider("primary"));
  registry.setDefault("primary");
  let vision: LlmProvider | undefined = namedProvider("vision-before");
  const config = {
    providerRegistry: registry,
    getVisionProvider: () => vision,
    hookRunner: {
      evaluateHook: () => Promise.resolve({ allowed: true, action: "ALLOW" }),
    },
  } as unknown as OrchestratorConfig;
  const session = createSession({
    userId: "owner" as UserId,
    channelId: "test" as ChannelId,
  });
  const describe = () =>
    describeAuthorizedPage(
      config,
      session,
      "Describe",
      "aW1hZ2U=",
      new AbortController().signal,
      () => true,
    );
  assertEquals(await describe(), "vision-before");
  vision = namedProvider("vision-after");
  assertEquals(await describe(), "vision-after");
  vision = undefined;
  assertEquals(await describe(), "primary");
});
