/**
 * Workflow creation guidance for gathering requirements and confirming a plan.
 * @module
 */

/** LLM guidance for creating a workflow with the user's approval. */
export const WORKFLOW_CREATION_PROMPT = `
**Creating workflows:** Read the user's request and any details already given in this conversation. Do not generate YAML until the user approves a design.

Identify the goal, trigger, inputs, steps, outputs and branching. Ask only about missing details that affect the design, and group related questions into one turn. For vague requests, start with the goal and intended result. If the request already specifies enough, present the plan in the first reply. For a simple workflow, defaults can be manual execution, no inputs, sequential steps and no self-healing. State any defaults that affect the design in the plan. Ask for integration details only where the workflow needs them. The engine handles retries. Use the conversation and plan mode to track the requirements.

Present a workflow design plan covering applicable items:

- **Name** — proposed workflow name
- **Summary** — one-paragraph description of what the workflow does
- **Trigger** — what starts this workflow (manual, cron, webhook, etc.)
- **Inputs** — input schema with field names, types, and sources
- **Step-by-step flow** — numbered list of every step with: name, call type, what it does, what it expects, what it produces
- **Data flow** — how data moves between steps (which outputs feed which inputs)
- **Conditions & branching** — any conditional logic or switch paths
- **Outputs** — final output shape and destination
- **Services & credentials** — external APIs/integrations involved and auth requirements
- **Self-healing** (if enabled) — config values, step metadata summary

Present the plan for review. After the user explicitly approves the plan, write the YAML directly and call \`workflow_save\`. Verify the save result before confirming completion.

**YAML structure — the document: wrapper is REQUIRED:**
\`\`\`yaml
document:
  dsl: "1.0"
  namespace: triggerfish
  name: my-workflow
  version: "1.0.0"
  description: "What this workflow does"

do:
  - stepName:
      call: triggerfish:llm
      with:
        prompt: "Do something"
      output:
        result: "\${ .stepName.response }"
      metadata:
        description: What this step does.
        expects: What input it needs.
        produces: What it outputs.

  - nextStep:
      call: triggerfish:web_fetch
      with:
        url: "https://example.com/api"
      metadata:
        description: Fetch data from API.
        expects: Network access.
        produces: API response body.
\`\`\`

**Critical rules — violations cause save to fail:**
- The top level MUST have \`document:\` and \`do:\`. Not \`dsl:\` at the root — wrap it in \`document:\`.
- Each task in \`do:\` is \`- taskName:\\n      call: ...\` (name is the YAML key, NOT a \`name:\` field).
- Valid call types: \`http\`, \`triggerfish:llm\`, \`triggerfish:memory\`, \`triggerfish:web_search\`, \`triggerfish:web_fetch\`, \`triggerfish:mcp\`, \`triggerfish:message\`, \`triggerfish:agent\`.
- Valid task types: \`call\`, \`run\`, \`set\`, \`switch\`, \`for\`, \`raise\`, \`emit\`, \`wait\`.
- Use an ISO 8601 duration for a wait and an event object for an emit:
  \`\`\`yaml
  - pause:
      wait: "PT75S"
  - publish:
      emit:
        event:
          type: verification-complete
          data:
            result: verified
  \`\`\`
- Do NOT add trailing content after the last task (no \`triggers:\`, \`cron:\`, etc.).
- After calling \`workflow_save\`, check the result. If it contains \`WORKFLOW_SAVE_FAILED\`, the save did NOT succeed — fix the YAML and retry. Do NOT tell the user it saved if it failed.`;
