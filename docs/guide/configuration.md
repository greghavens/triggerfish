# Configuration

Triggerfish is configured through a single YAML file at
`~/.triggerfish/triggerfish.yaml`. The setup wizard (`triggerfish dive`) creates
this file for you, but you can edit it manually at any time.

## Config File Location

```
~/.triggerfish/triggerfish.yaml
```

You can set individual values from the command line using dotted paths:

```bash
triggerfish config set <key> <value>
triggerfish config get <key>
```

Boolean and integer values are auto-coerced. Secrets are masked in output.

Validate your configuration with:

```bash
triggerfish config validate
```

## Models

The `models` section configures your LLM providers and failover behavior.

### Model connections

On a new installation, Dive offers the Triggerfish Gateway, direct providers,
and **More model gateways and custom endpoints** when choosing the default.
You can add other connections during the same setup. On an existing
installation, use **Add or update a model connection** to add one alongside
your configured default. Dive can test a connection with a small model request.
The catalog option reads provider and model metadata from the public Models.dev
catalog and saves the selected route in your YAML.

```yaml
models:
  primary:
    provider: triggerfish
  providers:
    triggerfish:
      licenseKey: "secret:cloud:licenseKey"
    vercel:
      model: anthropic/claude-sonnet-4-5
      apiKey: "secret:provider:vercel:apiKey"
    company:
      package: openai-compatible
      model: coder
      env: [COMPANY_GATEWAY_API_KEY]
      settings:
        baseURL: https://gateway.example.com/v1
      models:
        coder:
          modelID: upstream/coder-v2
          contextWindow: 131072
          maxTokens: 8192
        smaller-model: {}
```

`models.primary` stores the active gateway connection. Each provider can have its own
`model` and a `models` map of additional IDs. In that map, `modelID` maps a
local name to the API's model ID. Model entries can override `package` and
`settings` and set token limits. The package can be a transport shorthand
such as `openai-compatible/responses` or a supported SDK package ID such
as `@ai-sdk/anthropic`. Set `settings.baseURL` to
the API base URL, including any version prefix, and use `settings.headers`
and `settings.body` for provider-specific HTTP options. Nested strings
support `secret:` references. The `env` list identifies API-key environment
variables visible to the gateway process.

Gateway presets include Vercel AI Gateway, Cloudflare AI Gateway, OpenRouter, LLM Gateway, Merge Gateway,
Helicone, Eden AI, Kilo, Poe, AIHubMix, and SaladCloud. QVAC can be
configured against an existing OpenAI-compatible QVAC server. Azure, Bedrock, and Vertex also
have native transports. They accept deployment, region, project, and
credential settings as required by their APIs. Custom gateways can use
OpenAI Chat Completions, OpenAI Responses, or Anthropic Messages where the
gateway exposes the corresponding API. Use the catalog or configure the
package per model for gateways with multiple protocols.

Use `/models` to list connections and `/model company/coder` to select one.
The gateway saves the active connection in `models.primary` and uses it for
subsequent turns, including after clearing chat or restarting. Explicit
classification routes and reviewed agent profiles continue to apply.

Type `/connect` in Tidepool to open the provider picker. Select a provider,
enter or authorize its credentials, and choose a model. OpenRouter supports
browser sign-in and a masked API key, followed by the account's model list.
Triggerfish Gateway accepts an existing keychain license. The wizard verifies
the connection and activates it for the gateway.
Use Dive for cloud deployments with provider-specific settings.

### Approved classification routes

To reload approved chat providers between turns, set
`models.live_route_allowlists` to a mapping such as
`{ INTERNAL: [anthropic, openai] }`. The allowlist takes effect at startup.
Under the gateway base directory, create the operator-controlled
`data/model-routes.json` with one exact provider and model per allowlisted
classification. This example selects OpenAI for INTERNAL turns.

```json
{"INTERNAL":{"provider":"openai","model":"gpt-4o"}}
```

Use a private file and replace it atomically to select a different approved
route. The provider and model must already exist in the configured provider
registry. Each new turn reads the same selection across gateway and
background agents. Active turns keep their existing routes. A checkpoint
created with live reload keeps its original route across restart while that
route remains approved. A removed or revoked route requires operator review.
Older checkpoints without a route identity keep their existing recovery
behavior. Missing, invalid, or revoked selections stop new turns while reload
is enabled.
Unlisted classifications retain their startup routes. Omit the allowlist to
leave live reload disabled.

In owner chat, use the `live_model_route` action of `operator_runs` to
inspect a route. The `set_live_model_route` action takes the exact
`modelRouteClassification`, `modelProfile`, and configured
`modelRouteModel`, along with the inspected `expectedVersion` and a
request UUID. `reset_live_model_route` takes the same classification,
version, and request UUID fields and restores the approved file selection.
Both changes require confirmation. An identical retry returns the saved
receipt. A saved override takes priority over the file for that
classification until reset.


```yaml
models:
  # Which provider and model to use by default
  primary:
    provider: anthropic
    model: claude-sonnet-4-5-20250929

  # Optional: vision model for automatic image description when primary
  # model lacks vision support
  # vision: gemini-2.0-flash

  # Streaming responses (default: true)
  # streaming: true

  providers:
    anthropic:
      model: claude-sonnet-4-5-20250929

    openai:
      model: gpt-4o

    google:
      model: gemini-2.5-pro

    ollama:
      model: llama3
      endpoint: "http://localhost:11434" # Ollama default

    lmstudio:
      model: lmstudio-community/Meta-Llama-3.1-8B-Instruct-GGUF
      endpoint: "http://localhost:1234" # LM Studio default

    openrouter:
      model: anthropic/claude-sonnet-4-5

    zenmux:
      model: openai/gpt-5

    zai:
      model: glm-4.7

  # Failover chain: if primary fails, try these in order
  failover:
    - openai
    - google
```

API keys are stored in the OS keychain, not in this file. The setup wizard
(`triggerfish dive`) prompts for your API key and stores it securely. Ollama and
LM Studio are local and require no authentication.

## Channels

The `channels` section defines which messaging platforms your agent connects to
and the classification level for each.

```yaml
channels:
  cli:
    enabled: true
    classification: INTERNAL

  telegram:
    enabled: true
    ownerId: 123456789
    classification: INTERNAL

  signal:
    enabled: true
    endpoint: "tcp://127.0.0.1:7583"
    account: "+14155552671"
    classification: PUBLIC
    defaultGroupMode: mentioned-only

  slack:
    enabled: true
    classification: PUBLIC

  discord:
    enabled: true
    ownerId: "your-discord-user-id"
    classification: PUBLIC

  whatsapp:
    enabled: true
    phoneNumberId: "your-phone-number-id"
    classification: PUBLIC

  webchat:
    enabled: true
    classification: PUBLIC
    port: 18790

  email:
    enabled: true
    imapHost: "imap.gmail.com"
    smtpApiUrl: "https://api.sendgrid.com/v3/mail/send"
    imapUser: "you@gmail.com"
    fromAddress: "bot@example.com"
    ownerEmail: "you@gmail.com"
    classification: CONFIDENTIAL
```

Tokens, passwords, and API keys for each channel are stored in the OS keychain.
Run `triggerfish config add-channel <name>` to enter credentials interactively
-- they are saved to the keychain, never to this file.

### Channel Configuration Keys

Non-secret configuration in `triggerfish.yaml`:

| Channel  | Config Keys                                                    | Optional Keys                                                           |
| -------- | -------------------------------------------------------------- | ----------------------------------------------------------------------- |
| CLI      | `enabled`                                                      | `classification`                                                        |
| Telegram | `enabled`, `ownerId`                                           | `classification`                                                        |
| Signal   | `enabled`, `endpoint`, `account`                               | `classification`, `defaultGroupMode`, `groups`, `ownerPhone`, `pairing` |
| Slack    | `enabled`                                                      | `classification`, `ownerId`                                             |
| Discord  | `enabled`, `ownerId`                                           | `classification`                                                        |
| WhatsApp | `enabled`, `phoneNumberId`                                     | `classification`, `ownerPhone`, `webhookPort`                           |
| WebChat  | `enabled`                                                      | `classification`, `port`, `allowedOrigins`                              |
| Email    | `enabled`, `smtpApiUrl`, `imapHost`, `imapUser`, `fromAddress` | `classification`, `ownerEmail`, `imapPort`, `pollInterval`              |

Secrets (bot tokens, API keys, passwords, signing secrets) are entered during
channel setup and stored in the OS keychain.

### Default Classification Levels

| Channel  | Default        |
| -------- | -------------- |
| CLI      | `INTERNAL`     |
| Telegram | `INTERNAL`     |
| Signal   | `PUBLIC`       |
| Slack    | `PUBLIC`       |
| Discord  | `PUBLIC`       |
| WhatsApp | `PUBLIC`       |
| WebChat  | `PUBLIC`       |
| Email    | `CONFIDENTIAL` |

All defaults are configurable. Set any channel to any classification level.

## MCP Servers

Connect external MCP servers to give your agent access to additional tools. See
[MCP Gateway](/integrations/mcp-gateway) for the full security model.

```yaml
mcp_servers:
  github:
    command: npx
    args: ["-y", "@modelcontextprotocol/server-github"]
    env:
      GITHUB_PERSONAL_ACCESS_TOKEN: "keychain:github-pat"
    classification: CONFIDENTIAL

  filesystem:
    command: npx
    args: ["-y", "@modelcontextprotocol/server-filesystem", "/home/you/docs"]
    classification: INTERNAL
```

Each server must have a `classification` level or it will be rejected (default
deny). Use `command` + `args` for local servers (spawned as subprocesses) or
`url` for remote servers (HTTP SSE). Environment values prefixed with
`keychain:` are resolved from the OS keychain.

For help choosing classification levels, see the
[Classification Guide](./classification-guide).

### ScopeSentry inventory metadata writes

On the authenticated `scopesentry` connector, `inventory_write_requests`
maps `create_project` or `add_asset_tag` to a JSON string containing the exact
arguments allowed for that method. Set these arguments from the schema of your
deployed server. Activation grants those specific writes to the interactive
owner. Changing an argument requires updating the connector grant. The gateway
checks the current owner, method, arguments, connector identity and tool policy
before sending the request. POST policy controls disclosure of its response.

To require a fresh approval for each call, add `mcp_scopesentry_create_project`
or `mcp_scopesentry_add_asset_tag` to `tool_approval`.

### Import a completed ScopeSentry task

An operator starts the scan in ScopeSentry. To import its completed results,
configure the authenticated `scopesentry` MCP endpoint with
`additional_inventory_reads: [get_task]`, and select a Sentinel case with
reviewed membership rules. In owner chat, `operator_runs` supports
`scopesentry_inventory_sources` with `sourceDimension: "completed_task"` and
the exact `sourceProjectId`. Use a returned task ID as `sourceSelection` on
`import_scopesentry_inventory`, with the same project ID, case ID, revision
and a fresh UUID `requestId`. The operator reviews the query and the staged
publication separately. Reusing the request ID and original selection retrieves
the publication receipt.

The connector must support `get_task({id})` returning the task ID (`id` or
`_id`), project ObjectID (`projectId`, `project_id` or `project`), exact
`name`, `status: "completed"` and the UTC completion timestamp `completedAt`.
Each `list_assets` row must identify its task ObjectID (`taskId` or
`task_id`) and project ObjectID. This lets the
importer distinguish scans that reused a task name. A connector exposing only
task names or numeric status codes needs to supply these normalized fields
before using the completed-task import.

Sentinel imports in-scope subdomain and service metadata. For vulnerability
results it retains the reported severity, SHA-256 fingerprint of the scanner's
title and affected URL as external evidence. Each evidence record identifies
its source project, task, completion, result kind and page. The receipt records
the approved case scope, published graph digest, fingerprint of the source
pages, number of accepted source records, and number of new evidence records.
Reopening the receipt requires the reviewed case policy and connector grant.
For authenticated HTTPS, Sentinel checks the configured endpoint and
credential reference, then reads the exact completed task again using the
current credential on every receipt lookup. A generic stdio connector can reopen
the receipt during its original connection. Published evidence remains in the
case after either connector disconnects.

Each query reads up to 100 rows per result kind and page. The default is one
page. Use `page` and `pageCount` to review up to ten pages at a time.
After an interrupted publication, repeating the exact request lets Sentinel
settle the receipt if the graph matches the approved digest. If the graph has
moved on and the outcome cannot be established, the receipt stays pending.

## Owner-reviewed diagnostics and background runs

In owner chat, `custom_tool_manage` with `{"action":"catalog"}` lists the
supported diagnostic bindings and their underlying tool arguments. To preview
a staged change, use `inspect` with its exact tool name. The response includes
the prior and proposed binding, any recipient grant, and the revision needed
for an owner-approved test or activation. The `skills` diagnostic reports
installation counts and is available only to the interactive owner.

For a scheduled or delegated job, `operator_runs` can show the most recent
recorded tool events. Use `execution_traces` with the job's exact `id`,
`traceRole`, and `newestFirst: true`. Reuse the returned `nextCursor` to page
backward. Each event reports the tool, time, outcome, and classification. Use
`execution_trace_payload` with an exact ordinal to request a retained result
under its original permissions. The existing `inspect` and `cancel` actions
operate on the managed job ID.

### Interactive terminal in owner chat

When the terminal backend is available, authenticated owner chat exposes five
tools. An active skill must have both `run_command` and the specific terminal
operation in its tool list. The terminal runs in a disposable local environment
with an isolated filesystem and no network access.

| Tool | Operation |
| --- | --- |
| `shell_open` | Start a process with an explicit command and receive its session ID. Choose `hands-free` for polling, `interactive` to wait for a prompt, `dispatch` for long jobs with status notices, or `monitor` to watch output patterns. |
| `shell_send` | Send text, a return key, named keys, hexadecimal bytes, or a bracketed paste. Optionally wait for output. |
| `shell_read` | Read a bounded stream page, resume at a byte cursor, or inspect the visible terminal screen. |
| `shell_close` | Stop the process and release the terminal. |
| `shell_list` | List the terminals belonging to the current owner chat. |

The model can carry the session ID across turns in the same owner chat. Pass an
explicit command such as `/bin/sh` to open a shell for interactive input.
Interactive calls may return at a prompt, after a quiet interval, or at a timeout
while the process is still running. For long jobs, dispatch the command and call
`shell_read` with its session ID to retrieve output and check `running` and
`exit_code`. A `ready` notice can arrive while the job is running. Read responses
indicate when output has left the retained buffer. `shell_open` accepts up to
8 KiB of command text.
Each send accepts up to 16 KiB. Each terminal retains up to 256 KiB of stream
output. An idle process expires after 30 minutes. A process can run for up to
two hours, and its retained output stays readable for five minutes after exit.
Each owner scope can hold up to four terminals within the runtime-wide limit of
sixteen.

The terminal stays with its owner while another channel is active. It follows
increases in the owner's classification up to the chat's configured ceiling.
Resetting the owner session or changing its selected agent profile retires the
terminal. Interactive calls keep the transcript in that owner session. Durable
workflows and checkpointed recovery runs persist step results and cannot use
these terminal tools.

In CLI and Tidepool chats, watch and exit events are replies to the connection
that opened the terminal.
They contain status metadata. Delivery uses the existing read and output
policies. A disconnected recipient, a policy veto or an active non-owner turn
suppresses delivery. Channel adapters send ordinary chat responses and do not
forward these terminal status events.
The owner can inspect retained status with `shell_list` and request output
with `shell_read`.

### Answering an agent question

During an authenticated interactive CLI or Tidepool turn, `ask_user_question`
can pause the model for one to four decisions. Each question offers two to four
choices and accepts a typed answer. In terminal chat, enter `/answer 2`,
`/answer 1,3` for a multiple-selection question, or `/answer` followed by your
own words. In Tidepool, enter your response in the question form. The original
turn continues once you answer. Cancel the turn to stop waiting. A reply belongs
to the socket that received the prompt and passes the incoming-content and tool
response policies before the model sees it.

## Classification

The `classification` section controls how Triggerfish classifies and protects
data.

```yaml
classification:
  mode: personal # "personal" or "enterprise" (coming soon)
```

**Classification levels:**

| Level          | Description     | Examples                                              |
| -------------- | --------------- | ----------------------------------------------------- |
| `RESTRICTED`   | Most sensitive  | M&A documents, PII, bank accounts, medical records    |
| `CONFIDENTIAL` | Sensitive       | CRM data, financials, contracts, tax records          |
| `INTERNAL`     | Internal only   | Internal wikis, personal notes, contacts              |
| `PUBLIC`       | Safe for anyone | Marketing materials, public info, general web content |

For detailed guidance on choosing the right level for your integrations,
channels, and MCP servers, see the
[Classification Guide](./classification-guide).

## Policy

The `policy` section configures custom enforcement rules beyond the built-in
protections.

```yaml
policy:
  # Default action when no rule matches
  default_action: ALLOW

  # Custom rules
  rules:
    # Block tool responses containing SSN patterns
    - hook: POST_TOOL_RESPONSE
      conditions:
        - tool_name: "salesforce.*"
        - content_matches: '\b\d{3}-\d{2}-\d{4}\b'
      action: REDACT
      redaction_pattern: "[SSN REDACTED]"
      log_level: ALERT

    # Rate limit external API calls
    - hook: PRE_TOOL_CALL
      conditions:
        - tool_category: external_api
      rate_limit: 100/hour
      action: BLOCK
```

::: info The core security rules -- no write-down, session taint escalation,
audit logging -- are always enforced and cannot be disabled. Custom policy rules
add additional controls on top of these fixed protections. :::

### Tool approval inbox

Use `tool_approval` to require owner confirmation for exact root tool names. A `run_command` rule also applies to shell steps in saved workflows.

```yaml
tool_approval:
  - run_command
  - sentinel_publish_graph_fact
```

In authenticated terminal chat, `/approvals` lists requests. Use
`/approve UUID` or `/deny UUID` to decide one request. The inbox retains the
session, run, assignment when available, tool name, status, and outcome.
Tool arguments and results stay out of the inbox.

An operator can reconnect while the original call is waiting. Dispatch checks
current policy and assignment scope again after approval. Requests expire with
the live turn or the inbox deadline. A gateway restart retains the journal and
ends held calls. It does not retry a claimed action with an unknown outcome.

## Web Search & Fetch

The `web` section configures web search and content fetching, including domain
security controls.

```yaml
web:
  search:
    provider: brave # Search backend (brave is currently supported)
    max_results: 10
    safe_search: moderate # off, moderate, strict
  fetch:
    rate_limit: 10 # Requests per minute
    max_content_length: 50000
    timeout: 30000
    default_mode: readability # readability or raw
  domains:
    denylist:
      - "*.malware-site.com"
    allowlist: [] # Empty = allow all (minus denylist)
    classifications:
      - pattern: "*.internal.corp"
        classification: CONFIDENTIAL
```

Set up search from the command line:

```bash
triggerfish config set web.search.provider brave
```

The Brave API key is entered during `triggerfish dive` and stored in the OS
keychain.

::: tip Get a Brave Search API key at
[brave.com/search/api](https://brave.com/search/api/). The free tier includes
2,000 queries/month. :::

## Cron Jobs

Schedule recurring tasks for your agent:

```yaml
cron:
  jobs:
    - id: morning-briefing
      schedule: "0 7 * * *" # 7 AM daily
      task: "Prepare morning briefing with calendar, unread emails, and weather"
      channel: telegram # Where to deliver results
      classification: INTERNAL # Max taint ceiling for this job

    - id: pipeline-check
      schedule: "0 */4 * * *" # Every 4 hours
      task: "Check Salesforce pipeline for changes"
      channel: slack
      classification: CONFIDENTIAL
```

Each cron job runs in its own isolated session with a classification ceiling.
All cron actions pass through the normal policy hooks.

## Trigger Timing

Configure how often your agent performs proactive check-ins:

```yaml
trigger:
  interval: 30m # Check every 30 minutes
  classification: INTERNAL # Max taint ceiling for trigger sessions
  quiet_hours: "22:00-07:00" # Don't trigger during quiet hours
```

The trigger system reads your `~/.triggerfish/TRIGGER.md` file to decide what to
check on each wakeup. See [SPINE and Triggers](./spine-and-triggers) for details
on writing your TRIGGER.md.

## Webhooks

Configure inbound sources under `scheduler.webhooks`:

```yaml
scheduler:
  webhooks:
    enabled: true
    max_age_ms: 300000
    sources:
      deploy:
        secret: secret:deploy-webhook
        classification: INTERNAL
```

POST to `/webhooks/deploy` with `x-timestamp` containing the current Unix time
in milliseconds and `x-signature` (or `x-hub-signature-256`) containing
`sha256=<hex HMAC-SHA256 of timestamp + "." + body>`. The signature
authenticates both freshness and body. Duplicate claims are rejected before
dispatch, and production replay records persist across daemon restarts.

Existing body-only signers must explicitly set `allow_body_signature: true`
under their source. This legacy mode does not authenticate the timestamp and
relies on the bounded replay cache; it does not provide the same freshness
guarantee. Timestamp checks still apply unless `max_age_ms` is explicitly `0`.

## Full Example

Here is a complete example configuration with comments:

```yaml
# ~/.triggerfish/triggerfish.yaml

# --- LLM Providers ---
models:
  primary:
    provider: anthropic
    model: claude-sonnet-4-5-20250929
  providers:
    anthropic:
      model: claude-sonnet-4-5-20250929
    openai:
      model: gpt-4o
  failover:
    - openai

# --- Channels ---
channels:
  cli:
    enabled: true
    classification: INTERNAL
  telegram:
    enabled: true
    ownerId: 123456789
    classification: INTERNAL
  signal:
    enabled: false
  slack:
    enabled: false

# --- Classification ---
classification:
  mode: personal

# --- Policy ---
policy:
  default_action: ALLOW

# --- Cron ---
cron:
  jobs:
    - id: morning-briefing
      schedule: "0 7 * * *"
      task: "Prepare morning briefing"
      channel: telegram
      classification: INTERNAL

# --- Triggers ---
trigger:
  interval: 30m
  classification: INTERNAL
  quiet_hours: "22:00-07:00"
```

## Next Steps

- Define your agent's identity in [SPINE.md](./spine-and-triggers)
- Set up proactive monitoring with [TRIGGER.md](./spine-and-triggers)
- Learn all CLI commands in the [Commands reference](./commands)

## Account connections and model variants

Use Dive or Tidepool **Management → Models** for managed accounts. For a
ChatGPT plan, configure `account: chatgpt`, choose a model, and complete
sign-in using a browser on the gateway machine. Account discovery shows
models available to the signed-in plan. Manage app access and billing in
[ChatGPT usage settings](https://chatgpt.com/settings/usage).

Compatible providers can use an operator-registered device application with
`oauth.deviceUrl`, `oauth.tokenUrl`, `oauth.clientId`, and `oauth.audience`.
Set the audience to the HTTPS API origin. Use `modelsURL` for an explicit
account inventory URL on that origin. Configured loopback LM Studio, Ollama,
llama.cpp, and vLLM routes can use their standard model list endpoints.

Set per-model `variants` with `contextWindow`, `maxTokens`, `temperature`,
or transport-specific `providerOptions`. For example, a `deep` variant on
`company/coder` is selectable as `company/coder#deep`. An optional
`models.public_compaction_model` references a configured provider and model
for unconstrained PUBLIC history summarization.

### System One models

Triggerfish Gateway enables ARC Decisions automatically when it is the primary provider. It uses the gateway license and defaults to `arc-decisions-0.1`. To disable it, set `models.system_one.enabled` to `false`.

To use Jev directly with another primary model, add these entries to your existing `models` section:

```yaml
system_one:
  provider: typesafe
  model: jev-latest
providers:
  typesafe:
    apiKey: secret:provider:typesafe:apiKey
```

A direct TypeSafe connection also accepts `TYPESAFE_API_KEY`. To use another System One-compatible service, set `provider` to its configured provider name and supply its full POST URL in `models.providers.<name>.endpoint` and token in `apiKey`.

For an owner’s browser task, System One can choose the next action from controls on the current page and execute it through the managed browser tools. A single request such as “Click the Save button” uses one control decision. For a sequence, start with “Use the browser to” and quote any text to enter. The ordinary model handles requests that need planning beyond the available browser actions. Context compaction can keep relevant tool calls and results verbatim. The bundled jev-no-bullshit reviewer checks proposed replies against recorded actions and can request one revision per turn. It requires Python 3.10 or later. Honesty review is off by default. Set `plugins.jev-no-bullshit.enabled: true` to enable it.

System One is available for PUBLIC sessions by default. Each higher classification requires a matching pinned provider or an explicit grant. For example, set `models.system_one.provider: triggerfish` and `models.system_one.allowed_classifications: [INTERNAL]` to allow INTERNAL decisions through Triggerfish Gateway. Existing configurations without grants keep their matching pins and use the ordinary chat route for other higher classifications. Exact-model restrictions still apply. Plugins can declare `systemOne: true` in their manifest and use the third argument of their tool executor, `askSystemOne(state, questions)`, when the host supplies it.

## Project configuration

```yaml
coding_projects:
  example:
    repository: /absolute/path/to/repository
    classification: INTERNAL
    mode: build
    format_on_edit: true
    instructions: [docs/agent-guidance.md]
    commands:
      review: prompts/review.json
    checks:
      lint: [src/main.ts]
      types: [src/main.ts]
```

Projects can use PUBLIC or INTERNAL classification. The optional `mode` and
`model` set defaults for that project. Build turns expose scoped filesystem
tools. Plan turns allow reading and searching. Configure `format`, `lint`,
and `types` checks with exact relative files for the corresponding Deno
checks. Checks report diagnostics and exit status. Set `format_on_edit` to
format supported text files before the sandbox saves build edits.

Project commands can be Markdown prompts or JSON objects. A JSON command
contains a `prompt` and an `arguments` object mapping names to `string`,
`number`, or `boolean`. Reference a validated argument in the prompt as
`${argument}`.

## Streamable HTTP MCP connectors

Set a remote connector’s `transport` to `streamable_http` and its `url` to
the configured HTTPS MCP endpoint. To authorize a registered OAuth device
application, set `oauth` as above with the connector origin and run
`triggerfish config authorize-connector <id>`. For an independently issued
bearer token, set `bearer_token_ref: keychain:<name>`. The connection sends
credentials only to its configured endpoint. Tidepool connector management
can list resources and prompt names for admitted connectors.
