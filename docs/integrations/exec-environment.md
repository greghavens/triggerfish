# Agent Execution Environment

The Agent Execution Environment is Triggerfish's self-development capability --
a first-class code workspace where the agent can write code, execute it, observe
output and errors, fix issues, and iterate until something works. This is what
enables the agent to build integrations, test ideas, and create new tools on its
own.

## Plugins and Agent Workspaces

Unless user configuration grants `trust: trusted`, [dynamic plugins](./plugins)
are imported and executed only inside permission-restricted Deno Workers, which
can read their plugin directory, reach declared endpoints, and import modules
only from public registries (deno.land, jsr.io, esm.sh, cdn.jsdelivr.net,
registry.npmjs.org, unpkg.com). With that grant, the module is imported in the
Triggerfish process; its executor runs with the process's permissions only if
the manifest also declares `trusted`, and otherwise runs in a worker.

The agent execution environment provides persistent workspaces for writing,
running, and debugging agent-generated code. Its policy checks and filesystem
boundaries are separate from plugin execution permissions.

## The Feedback Loop

The core quality differentiator. This is the same pattern that makes tools like
Claude Code effective -- a tight write/run/fix cycle where the agent sees
exactly what a human developer would see.

### Step 1: Write

The agent creates or modifies files in its workspace using `write_file`. The
workspace is a real filesystem directory scoped to the current agent.

### Step 2: Execute

The agent runs the code via `run_command`, receiving the complete stdout,
stderr, and exit code. No output is hidden or summarized. The agent sees exactly
what you would see in a terminal.

### Step 3: Observe

The agent reads the full output. If errors occurred, it sees the full stack
trace, error messages, and diagnostic output. If tests failed, it sees which
tests failed and why.

### Step 4: Fix

The agent edits the code based on what it observed, using `write_file` or
`edit_file` to update specific files.

### Step 5: Repeat

The agent runs again. This loop continues until the code works -- passing tests,
producing correct output, or achieving the stated goal.

### Step 6: Persist

Once working, the agent can save its work as a [skill](./skills) (SKILL.md +
supporting files), register it as an integration, wire it into a cron job, or
make it available as a tool.

::: tip The persist step is what makes the exec environment more than a
scratchpad. Working code does not just disappear -- the agent can package it
into a reusable skill that runs on schedule, responds to triggers, or is invoked
on demand. :::

## Available Tools

| Tool             | Description                                      | Output                                   |
| ---------------- | ------------------------------------------------ | ---------------------------------------- |
| `write_file`     | Write or overwrite a file in the workspace       | File path, bytes written                 |
| `read_file`      | Read file contents from the workspace            | File contents as string                  |
| `edit_file`      | Apply targeted edits to a file                   | Updated file contents                    |
| `run_command`    | Execute a shell command in the workspace         | stdout, stderr, exit code, duration      |
| `list_directory` | List files in the workspace (recursive optional) | File listing with sizes                  |
| `search_files`   | Search file contents (grep-like)                 | Matching lines with file:line references |

## Workspace Structure

Each agent gets an isolated workspace directory that persists across sessions:

```
~/.triggerfish/workspace/
  <agent-id>/                     # Per-agent workspace
    scratch/                      # Temporary working files
    integrations/                 # Integration code being developed
      notion-sync/
        index.ts
        index_test.ts
        package.json
      salesforce-report/
        main.py
        test_main.py
    skills/                       # Skills being authored
      morning-briefing/
        SKILL.md
        briefing.ts
    .exec_history                 # Execution log for audit
  background/
    <session-id>/                 # Temporary workspace for background tasks
```

Workspaces are isolated between agents. One agent cannot access another agent's
workspace. Background tasks (cron jobs, triggers) get their own temporary
workspace scoped to the session.

## Integration Development Flow

When you ask the agent to build a new integration (for example, "connect to my
Notion and sync tasks"), the agent follows a natural development workflow:

1. **Explore** -- Uses `run_command` to test API endpoints, check auth,
   understand response shapes
2. **Scaffold** -- Writes integration code using `write_file`, creates a test
   file alongside it
3. **Test** -- Runs tests with `run_command`, sees failures, iterates
4. **Install deps** -- Uses `run_command` to add required packages (npm, pip,
   deno add)
5. **Iterate** -- Write, run, fix loop until tests pass and the integration
   works end-to-end
6. **Persist** -- Saves as a skill (writes SKILL.md with metadata) or wires into
   a cron job
7. **Approval** -- Self-authored skill enters `PENDING_APPROVAL` state; you
   review and approve

## Language and Runtime Support

The execution environment runs on the host system, with access to multiple
runtimes:

| Runtime | Available Via                         | Use Case                            |
| ------- | ------------------------------------- | ----------------------------------- |
| Deno    | Direct execution                      | TypeScript/JavaScript (first-class) |
| Node.js | `run_command node`                    | npm ecosystem access                |
| Python  | `run_command python`                  | Data science, ML, scripting         |
| Shell   | `run_command sh` / `run_command bash` | System automation, glue scripts     |

The agent can detect available runtimes and choose the best one for the task.
Package installation works via the standard toolchain for each runtime.

## Security Boundaries

The exec environment applies policy checks to tool execution and output.

### Policy Integration

- Every `run_command` call fires the `PRE_TOOL_CALL` hook with the command as
  context
- Command allowlist/denylist is checked before execution
- Output is captured and passed through the `POST_TOOL_RESPONSE` hook
- Network endpoints accessed during execution are tracked via lineage
- If code accesses classified data (for example, reads from a CRM API), session
  taint escalates
- Execution history is logged to `.exec_history` for audit

### Hard Boundaries

These boundaries are never crossed, regardless of configuration:

- Cannot write outside the workspace directory
- Cannot execute commands on the denylist (`rm -rf /`, `sudo`, etc.)
- Cannot access other agents' workspaces
- All network calls governed by policy hooks
- All output classified and contributes to session taint
- Resource limits enforced: disk space, CPU time per execution, memory

::: warning SECURITY Every command the agent runs passes through the
`PRE_TOOL_CALL` hook. The policy engine checks it against the command
allowlist/denylist before execution begins. Dangerous commands are blocked
deterministically -- the LLM cannot influence this decision. :::

### Enterprise Controls

Enterprise admins have additional controls over the exec environment:

- **Disable exec entirely** for specific agents or roles
- **Restrict available runtimes** (for example, allow only Deno, block Python
  and shell)
- **Set resource limits** per agent (disk quota, CPU time, memory ceiling)
- **Require approval** for all exec operations above a classification threshold
- **Custom command denylist** beyond the default dangerous-command list

## Choosing a subagent model

The owner can ask Triggerfish to delegate a task to Claude or Codex. The
`subagent` tool accepts `agent: claude` or `agent: codex`, a task, an optional
task name, and relevant parent context. A comma-separated `tools` argument can
narrow the delegated tool profile. The subagent uses the same workspace policy,
tool hooks, cancellation, and result delivery as other Triggerfish subagents.

Configure the Claude model under `models.providers.anthropic` and the Codex
model under `models.providers.openai`. In `models.subagent_allowlists`, include
the corresponding provider at each classification allowed to send assignments
to it. For example, `{ INTERNAL: [anthropic, openai] }` enables both choices for
INTERNAL assignments. The named model runs through Triggerfish using the provider
API. It requires provider credentials and access to the configured model.

For an installed coding CLI, choose `agent: claude-code`, `agent: codex-cli`,
or `agent: opencode`. Triggerfish sends the assignment and any supplied code
context to the app. The app uses its own sign-in and configured model by default.
Use `model` and `reasoning` to override them for one assignment. Codex and
OpenCode also accept a configured `backend`. For OpenCode, either specify a
`provider/model` reference or supply the backend and model separately. Its
reasoning override selects a variant of that model.
These workers return their analysis to the parent, which uses its normal tools
to apply and verify workspace changes. Sharing a classified assignment with a
CLI uses Triggerfish's existing owner approval.

The OpenCode integration requires OpenCode 2.2.3 or later in the 2.x series.
Codex custom backends can use their configured static credentials or standard
provider key variables. Command-backed credentials are unavailable in this mode.
