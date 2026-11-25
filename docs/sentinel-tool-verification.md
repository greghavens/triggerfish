# Sentinel tool verification

This audit distinguishes model-callable tools from operator
controls and identifies full or partial workflow coverage. A similarly named
tool, a provider-visible declaration, and a tested dispatch are separate claims.

Sentinel has a fixed model allowlist and checks the same role again at dispatch.
Interactive sessions can delegate one level. Leased workers receive their pinned
assignment and additional tools only when the required service and policy are
configured. The planner receives structured case facts and submits a validated
plan. Operator functions enter through the authenticated chat, Tidepool, or CLI
routes. [Model registration and dispatch](../src/gateway/sentinel_agent.ts),
[planner and lease execution](../src/gateway/sentinel_adaptive_runtime.ts),
[Tidepool handlers](../src/gateway/startup/services/tidepool_sentinel.ts),
[CLI](../src/cli/commands/sentinel.ts).

## Worker management, goals, and planning

| Workflow | Sentinel verification |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `get_worker_output`, `get_worker_trace`, `search_all_worker_traces` | Model-callable `sentinel_worker_observation` reopens a committed observation. `sentinel_worker_trace_search` searches saved review traces in the permitted scope. Coverage is structured Sentinel observations and bounded review traces. [Agent fixture](../tests/sentinel/agent_test.ts), [shared observation fixture](../tests/sentinel/intermediate_workflow_gateway_test.ts). |
| `list_worker_traces` | The Sentinel trace search supports bounded enumeration. Tidepool can inspect the selected case timeline. There is no global unscoped trace listing. [Agent fixture](../tests/sentinel/agent_test.ts), [workspace fixture](../tests/sentinel/tidepool_workspace_test.ts). |
| `add_intent`, `add_hint` | Planner output can propose defensive evidence work. Tidepool task hints and model-callable `sentinel_case_hints` cover operator guidance and worker receipt. A model-facing freeform intent or hint writer would require a defined review and attribution contract. [Planner fixture](../tests/sentinel/live_workflow_planning_test.ts), [workspace fixture](../tests/sentinel/tidepool_workspace_test.ts). |
| `steer_work`, `kill_work` | Authenticated native chat and Tidepool expose status, steer, and stop for an exact case assignment and revision. The route requires a request UUID and the current assignment. Review workers have no general model-facing steering or termination tool. [Authenticated Tidepool fixture](../tests/gateway/sentinel_live_worker_control_test.ts), [checkpoint and stop regressions](../tests/sentinel/worker_controls_test.ts). |
| `list_goals`, `set_goals`, `prove_goal`, `goal_met`, `set_constraints`, `TodoWrite` | Model-callable `sentinel_goal_state` reads formal goal state. Operators approve start/append via chat, and the completion adapter evaluates criteria against saved evidence. Tidepool shows the adaptive queue. There is no generic model mutation of goal definitions, execution constraints, or a freeform todo store. [Formal goal fixture](../tests/gateway/sentinel_formal_goal_test.ts), [completion fixture](../tests/sentinel/goal_completion_adapter_test.ts), [workspace fixture](../tests/sentinel/tidepool_workspace_test.ts). |
| `list_tasks`, `spawn_task`, `pause_task`, `add_task_hint`, `list_llm_profiles` | Tidepool lists queues and manages cases. The planner creates validated task proposals. Interactive Sentinel models can call `sentinel_subagent` for one bounded child, which is distinct from creating a new case or delegating durable work. Task hints are operator-managed. Sentinel has no model-facing profile directory or cross-case orchestration control. [Planner fixture](../tests/sentinel/live_workflow_planning_test.ts), [agent fixture](../tests/sentinel/agent_test.ts), [workspace fixture](../tests/sentinel/tidepool_workspace_test.ts). |
| `get_task_worker_trace`, `list_task_worker_traces`, `search_task_worker_traces` | Sentinel workers can search the case’s scoped traces and reopen assigned prior evidence. Tidepool allows explicit case selection and historical revision inspection. Cross-case worker access is limited to explicitly approved shared evidence types. [Agent fixture](../tests/sentinel/agent_test.ts), [shared evidence fixture](../tests/sentinel/asset_discovery_gateway_test.ts). |


## Host tools and extensions

| Workflow | Sentinel verification |
| ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Read`, `Write`, `Edit`, `MultiEdit`, `LS`, `Glob`, `Grep`, `Bash`, `Sleep`, `skill`, `MCP` | Sentinel model tools read typed, scoped evidence through dedicated readers. The host triage reader is a CLI path. Generic filesystem mutation, shell, open-ended delays, and unrestricted extension discovery are outside the isolated model surface. [Agent fixture](../tests/sentinel/agent_test.ts), [host triage fixture](../tests/sentinel/host_triage_test.ts). |
| `create_skill`, `update_skill_file`, `create_custom_tool`, `update_custom_tool`, `create_mcp`, `update_mcp` | Sentinel model roles cannot modify the tool catalog or add a connector. Operator-configured live GitHub workflow reads use a fixed connector and destination with policy verification. Extending that approach would require one typed connector and policy per approved operation. [Approved and denied read fixture](../tests/sentinel/live_workflow_planning_test.ts). |


## Graph, inventory, and findings

| Workflow | Sentinel verification |
| ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `graph_overview`, `list_findings`, `list_facts`, `node_detail`, `expand_digest` | Model-callable `sentinel_report`, `sentinel_provenance_search`, `sentinel_provenance_node`, `sentinel_trace`, `sentinel_path`, and `sentinel_impact` read the pinned graph and saved provenance. Nodes and saved observations reopen by exact ID. There is no generic digest cache lookup or broad fact catalog writer. [Agent fixture](../tests/sentinel/agent_test.ts), [fact reuse fixture](../tests/sentinel/fact_satisfaction_gateway_test.ts). |
| `get_task_graph`, `list_task_findings`, `get_task_node_detail` | Sentinel model readers operate on the worker’s case and revision. Tidepool supports named case selection and graph inspection. Approved exact cross-case finding sources have a dedicated scoped reader. [Workspace fixture](../tests/sentinel/tidepool_workspace_test.ts), [finding source fixture](../tests/sentinel/shared_finding_source_test.ts). |
| `insert_assets`, `list_assets`, `list_companies`, `add_company_scope`, `add_task_scope`, `list_untested_assets`, `delete_assets_by_host` | Inventory is imported or synchronized by operators. Workers can inspect their assignment and, when enabled, submit exact discovery claims for operator approval. Approved cross-case discoveries can be reopened with their source provenance. Sentinel coverage reports visibility from retained evidence. Dedicated company records, a company/task scope editor, and a per-host testing ledger and bulk delete action are absent from the Sentinel tool surface. [Discovery fixture](../tests/sentinel/asset_discovery_gateway_test.ts), [asset lineage fixture](../tests/sentinel/source_asset_lineage_test.ts), [workspace fixture](../tests/sentinel/tidepool_workspace_test.ts). |
| `record_fact`, `report_finding` | Configured leased workers can publish a typed validated workflow observation via `sentinel_publish_workflow_observation`. Another worker can reopen it before final review. Findings enter Sentinel through trusted defensive inventory or telemetry, with evidence-backed assessment notes. Arbitrary model-authored fact and finding publication remains a gap. [Intermediate observation fixture](../tests/sentinel/intermediate_workflow_gateway_test.ts), [workspace fixture](../tests/sentinel/tidepool_workspace_test.ts). |
| `get_finding_retest_context`, `record_finding_retest_result`, `update_finding_report` | Sentinel tracks control verification evidence and uses failed verification as a defensive planning input. Operators can inspect or export the retained case report. There is no model-facing operation to initiate an active retest or edit a versioned analyst report. [Control verification fixture](../tests/sentinel/control_verification_test.ts), [workspace fixture](../tests/sentinel/tidepool_workspace_test.ts). |


## Captured traffic and finding evidence

| Workflow | Sentinel verification |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `traffic_search`, `traffic_get`, `traffic_blob` | Sentinel can inspect scrubbed capture metadata and linked evidence via its pinned graph. Owner-authorized capture remains an independent input. A model-facing typed traffic index interface and exact transaction reader would require explicit redaction and role policy. Raw traffic blobs are outside the Sentinel model surface. [Configured capture fixture](../tests/sentinel/native_capture_test.ts), [traffic stream fixture](../tests/sentinel/traffic_stream_test.ts). |
| `get_finding_traffic`, `bind_finding_traffic` | Saved graph links and provenance let operators reopen finding evidence. A typed, operator-approved binding of a scrubbed transaction to a finding is a remaining gap. [Agent fixture](../tests/sentinel/agent_test.ts), [workspace fixture](../tests/sentinel/tidepool_workspace_test.ts). |


The local audit reran 38 tests across isolated agents, asset discovery, fact
satisfaction, intermediate observations, approved workflow reads, formal goals,
configured capture, host triage, and rule export. These fixtures exercise local
dispatch and replay with synthetic evidence and mocked connector transport. The
additional linked fixtures identify coverage for flows outside that rerun.
