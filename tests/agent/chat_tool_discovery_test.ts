import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { createOrchestrator } from "../../src/agent/orchestrator/orchestrator.ts";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import { searchToolsDefinition } from "../../src/agent/dispatch/tool_search.ts";
import { createHookRunner } from "../../src/core/policy/hooks/hooks.ts";
import { createPolicyEngine } from "../../src/core/policy/engine.ts";
import {
  type ChannelId,
  createSession,
  type UserId,
} from "../../src/core/types/session.ts";

Deno.test("owner chat discovers specialized schemas, rejects guesses and rechecks role visibility on every call", async () => {
  const specialty = {
    name: "inventory_lookup",
    description: "Find a shipment",
    parameters: {
      code: { type: "string", description: "Shipment identifier" },
    },
  };
  const catalog = [
    searchToolsDefinition,
    specialty,
    ...Array.from(
      { length: 60 },
      (_, i) => ({
        name: "fixture_" + i,
        description: "Fixture",
        parameters: {},
      }),
    ),
  ];
  const registry = createProviderRegistry();
  let visible = true;
  let round = 0;
  const executed: string[] = [];
  registry.register({
    name: "fixture",
    supportsStreaming: false,
    complete(messages, tools) {
      const offered = tools as {
        function: {
          name: string;
          description: string;
          parameters: { required: string[] };
        };
      }[];
      const names = offered.map((tool) => tool.function.name);
      const request = (name: string, args = {}) => ({
        content: "",
        toolCalls: [{
          type: "function",
          id: String(round),
          function: { name, arguments: JSON.stringify(args) },
        }],
        usage: { inputTokens: 1, outputTokens: 1 },
      });
      switch (++round) {
        case 1:
          assertEquals(String(messages[0].content).includes("Shipment procedure."), false);
          assertEquals(names, ["search_tools", "read_more"]);
          assertStringIncludes(offered[0].function.description, specialty.name);
          return Promise.resolve(request(specialty.name));
        case 2:
          assertStringIncludes(String(messages.at(-1)?.content), "unavailable");
          return Promise.resolve(
            request("search_tools", { query: "shipment" }),
          );
        case 3:
          assertEquals(JSON.parse(String(messages.at(-1)?.content)), {
            tools: [{ name: specialty.name }],
            total: 1,
          });
          assertEquals(names, ["search_tools", specialty.name, "read_more"]);
          assertEquals(offered[1].function.parameters.required, ["code"]);
          return Promise.resolve(request(specialty.name, { code: "a" }));
        case 4:
          assertStringIncludes(String(messages.at(-1)?.content), "arrived");
          visible = false;
          return Promise.resolve(request(specialty.name, { code: "b" }));
        case 5:
          assertStringIncludes(String(messages.at(-1)?.content), "unavailable");
          assertEquals(names, ["search_tools", "read_more"]);
          assert(!offered[0].function.description.includes(specialty.name));
          break;
        case 6:
          // A second user turn starts with a fresh set of loaded tools.
          assertEquals(names, ["search_tools", "read_more"]);
          break;
        case 7:
          // An explicitly named tool is usable on the first round.
          assertStringIncludes(String(messages[0].content), "Shipment procedure.");
          assert(names.includes(specialty.name));
          break;
        default:
          throw new Error("Unexpected model call");
      }
      return Promise.resolve({
        content: "Done.",
        toolCalls: [],
        usage: { inputTokens: 1, outputTokens: 1 },
      });
    },
  });
  registry.setDefault("fixture");
  const agent = createOrchestrator({
    providerRegistry: registry,
    hookRunner: createHookRunner(createPolicyEngine()),
    isOwnerSession: () => true,
    tools: catalog,
    getOfferedToolPrompt: (names) => names.has(specialty.name) ? "Shipment procedure." : "",
    filterTools: (tools) =>
      visible ? tools : tools.filter((tool) => tool.name !== specialty.name),
    toolExecutor: (name) => {
      executed.push(name);
      return Promise.resolve("arrived");
    },
  });
  const session = createSession({
    userId: "owner" as UserId,
    channelId: "cli" as ChannelId,
  });
  for (
    const message of [
      "Check a shipment.",
      "Any updates?",
      "Use inventory_lookup.",
    ]
  ) {
    assert(
      (await agent.executeAgentTurn({
        session,
        message,
        targetClassification: "PUBLIC",
      })).ok,
    );
    visible = true;
  }
  assertEquals(round, 7);
  assertEquals(executed, [specialty.name]);
});
