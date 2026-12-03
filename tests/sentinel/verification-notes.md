# Sentinel verification notes

### Deployment verification

| Workflow                                    | Evidence reviewed                                                                                                                                                                                                                                                                         | Remaining verification or implementation                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| In-app mode and isolated workers            | Gateway and Tidepool WebSocket tests cover routing, context changes, case switching, and disconnect cleanup. PTY and piped terminal smoke tests verified tool switching and standalone workers against a real gateway.                                                                    | A native Linux build verified mode switching, context clearing, standalone worker tools, and background revision advancement against a real gateway with a local model stub. Other native platforms remain open.                                                                                                                                    |
| Persistent assessment and adaptive planning | Assessment service and runtime tests cover worker limits, evidence-driven reopening, operator hints, prerequisite tasks, and rejection of obsolete results.                                                                                                                               | Gateway restart tests recovered an expired deterministic lease and resumed interrupted planner and worker calls through a loopback model stub. Verification with a deployed model provider remains open.                                                                                                                                            |
| Shared graph and evidence provenance        | Provenance tests cover traversal, explicit task and evidence links, and unresolved references. Tidepool browser checks opened exact alerts from live, saved, and removed task evidence and reopened an archived worker source by digest after the reporting case published a replacement. | An authenticated Chromium session opened the original Suricata alert and exported its incident, independent Winlogbeat alert, and completed review from a running gateway. Production case verification remains open.                                                                                                                               |
| Telemetry and detection                     | Adapter tests and the Tidepool workspace tests cover normalization and case-scoped incident review from published telemetry.                                                                                                                                                              | Suricata packet replay and an independent Winlogbeat fixture produced a case-linked incident and completed gateway review. The running gateway processed both streams before stdin closed. A separate Zeek replay verified source-only notice attribution through incident review. Live mirror-port hardware and production collectors remain open. |
| Findings, reporting, and operator activity  | Tidepool exposes findings, task activity, and saved-revision exports. A Chromium download verified worker history escapes embedded text-direction controls and markup. Active cases can opt in to INTERNAL incident count notifications.                                                  | Verified delivery through a running gateway to authenticated Tidepool with synthetic alerts. Verify external channels in a configured deployment.                                                                                                                                                                                                   |
| Containment                                 | A gateway-backed worker rejected an unlisted tool call from a loopback model stub. Authenticated WebSocket tests cover access denial. Web-fetch enforcement covers URL hosts and redirect targets.                                                                                        | With isolated DNS and HTTP, a quarantine applied in authenticated Tidepool blocked the next configured fetch to a hostname resolving to that IP. The server received requests before quarantine and after release only. A separate check verified redirect enforcement. Production DNS and other deployment egress controls remain open.            |

### Capability verification

| Capability                                | Sentinel behavior and verification                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Remaining gap and evidence needed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Observation-driven planning               | The committed observation set contributes to the durable round identity. The planner receives recent results that fit the input budget and can search or retrieve exact older and larger results. A planner assignment can cite an observation, which gives it a completed source prerequisite and a provenance link. A loopback model fixture received the exact stored observation and produced a follow-up whose claim waited for a second prerequisite. Authenticated Tidepool opened the cited observation from that follow-up. | A restarted gateway processed a pending observation round once and retried an in-flight round with the same input after a hard crash. Live evidence superseded an older provider call. Committed model review summaries also enter the next planning round. Planner citations distinguish the raw worker result from the saved model review. Both preserve the completed source prerequisite and open the cited record.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Cross-worker observations                 | Workers can search saved review steps and observation content, inspect provenance nodes, and read exact persisted results in bounded pages. A pinned worker fixture received the exact result and rejected another case and evidence revision.                                                                                                                                                                                                                                                                                       | A gateway-backed follow-up worker retrieved the preceding worker's exact result and saved a trace for the retrieval. A revision-change regression verifies that an unchanged result is carried forward byte-for-byte under a new assignment ID. Each revision rejects the other revision’s assignment ID. An isolated running gateway with a local model stub also verified cross-revision reuse: the new source assignment had zero attempts, the later worker retrieved the original observation exactly through its current-revision ID, and authenticated Tidepool returned both the saved follow-up lineage and the original archived assignment. A regression verifies that a reopened model-review-cited task remaps its prerequisites and keeps the original citation in the archive.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Shared inventory and per-case provenance  | Cases can share selected inventory through topology links and archive exact source digests. Each case keeps its own revision history, observations and assignments. Graphs support filtered traversal, shortest paths and direct references from provenance to imported assets.                                                                                                                                                                                                                                                      | Tidepool links an exact source case, snapshot digest, and asset back to saved evidence in a consuming case. Browser and gateway-handler fixtures reopened the historical citation after the source changed. Adaptive worker trace citations also reopen the saved review after source replacement. Assessment-level review trace links also reopen and expand the exact saved review after source replacement. Tidepool can load citation pages across cases. The gateway fixture returned all 22 fixture citations without duplicates, and Chromium opened a review from the final page. Pages reflect the retained citations available at request time.                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Durable task list and analyst review      | Dependencies gate claims. Queue changes can be prioritized, held or sent for analyst approval. Lease recovery and stale-write rejection have store and runtime tests.                                                                                                                                                                                                                                                                                                                                                                | The gateway approval handler applied a model-generated prerequisite change, a new task, and a citation on an existing task together. A worker commit on the same evidence revision superseded the pending proposal and left all three unchanged. Tidepool displays the proposed citation before approval. A citation-only proposal inherits the cited task’s existing prerequisites when `dependsOn` is omitted. A gateway regression covers preserved prerequisites under approval and supersession. An existing worker-cited task can accept a supplemental upstream alert while retaining both provenance links. The regression verifies both links in the approved plan and confirms that a superseded proposal leaves the worker citation intact. A planner can create a new task citing both a completed worker observation and an exact upstream alert. A gateway and Tidepool regression verifies both links, the worker prerequisite, and simultaneous supplemental citations. Fact-driven reopening retries when the newer revision has derived the deterministic prerequisite. The regression also removes the supporting graph relationship and verifies that the dependent is not restored.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Detection rules, indicators, and coverage | Sentinel ingests sensor and identity events, correlates alerts, imports indicators and exports detection rules and an ATT&CK Navigator layer.                                                                                                                                                                                                                                                                                                                                                                                        | The four native correlations have field and blind-spot mappings and positive and benign replay fixtures. Forty-three exact upstream checks have adapter-to-coverage replay evidence. Navigator mappings can additionally filter by triggering action within an alert type. Splunk conversion exposed fixed buckets in the event pack. A separate export matches the four already-correlated native alerts and converted to four simple searches. Isolated OpenSearch executed four native alert selectors and six upstream source-action selectors against positive and benign fixtures. Authenticated Tidepool opened the exact saved alert from an upstream check; revision and Chromium fixtures covered paging across all exact matches, excluding a different action and opening a match outside the initial graph sample. Worker tests also paged exact source-action evidence from an archived assigned revision after newer alerts arrived. A running gateway with a local model stub retrieved the exact saved alert and persisted its check and alert IDs on a scoped follow-up. A gateway planner and Tidepool regression verifies the archived alert-to-task relationship after the live feed changes and rejects citations for a different check or asset. An isolated running gateway and a regression changed and removed an exact alert with inventory held constant. The affected task reopened, retained a valid citation, and recorded removal of the invalidated citation. Tidepool still resolved the original archived alert. A running gateway with a local model stub attached a second same-check alert to an existing task and preserved the prior revision. A regression verifies duplicate delivery, removal, and reopening each exact archived alert in Tidepool. A running gateway with a local model stub attached a second check to an existing task. A regression verifies independent removal and preservation and exact Tidepool drill-down for both archived citations. Broader upstream coverage remains open. Windows Security log clear events (1102) replayed through Winlogbeat normalization, exact coverage, and Sigma export. A running gateway with a local model stub retrieved and cited the replayed alert. An isolated Winlogbeat replay matched all 14 Exploit Protection actions, the Attack Surface Reduction block, two Controlled Folder Access actions, and the existing Network Protection block. Audit-only, wrong-provider, and non-blocking font controls were excluded, and the three new exact checks agreed with the generated Sigma export. A Winlogbeat replay and Sigma export verified separate checks for Defender malware detection, remediation failure, and real-time protection disablement. Previously normalized disablement records need source replay to gain their exact action. CloudTrail IAM policy changes and Kubernetes RBAC binding changes now have exact coverage and Sigma exports. Adapter fixtures cover all 14 IAM and 10 Kubernetes action selectors, and a CLI replay excludes denied, failed, and read-only requests. Kubernetes records normalized before the action was added require source replay. Entra replay verified all three supported active directory role grant actions, exact evidence references, and Sigma export. Failed and eligibility-only events were excluded. Entra grant evidence retains validated GUIDs from explicit role and administrative unit targets. Those IDs describe targets in the same audit record. An isolated running gateway returned them to the planner and authenticated Tidepool from the saved revision. Display names and unrelated target fields are omitted. The Entra adapter also reads the new values of `Role.ObjectID` and `Role.TemplateId` from each grantee’s modified properties and labels their source separately from explicit targets. Fixtures based on captured audit records verify canonical IDs, exclusion of old values and unrelated fields, and no leakage between grantees. Administrative scopes encoded only in modified properties still need a representative source record before an exact selector can be verified. Upstream citations now resolve unique inventory aliases using the saved graph. A gateway and Tidepool regression verifies exact archived lookup and withdrawal when a newer graph makes an alias ambiguous. Production SIEM routing remains a separate deployment check. Closure requires representative production events and confirmed routing, plus positive and benign replay fixtures for each additional check. |
| Host triage                               | The standalone Linux host-triage CLI checked current process names from /proc without a collector. An isolated fixture matched the expected process indicator, skipped an unmatched rule, and returned evidence IDs.                                                                                                                                                                                                                                                                                                                 | Local process triage samples current process names. An isolated CLI fixture confirmed exact TCP listener matching and exclusion of established client sockets. The standalone CLI matched table names from a read-only SQLite snapshot and an operator-supplied PostgreSQL export. An isolated live PostgreSQL fixture verified Unix-socket collection under a restricted role. The CLI matched only the visible table while inherited connection overrides were present. Deployment visibility depends on the local role grants.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Evidence capture                          | Sentinel imports HTTP and DNS evidence. An isolated gateway web fetch verified opt-in metadata redaction before publication and excluded redirects, unlisted origins, and requests without opt-in. Authenticated Tidepool opened the exact saved record and its asset relationship.                                                                                                                                                                                                                                                  | The rolling feed retains up to 100 distinct observations across gateway restarts. Broader retention and other capture paths remain separate scope.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Operator reporting and settings           | Tidepool offers authenticated case controls, live status, revision exports, notifications and localized Markdown reports.                                                                                                                                                                                                                                                                                                                                                                                                            | Chromium verified the case view and Markdown downloads in all five languages. Gateway regressions kept saved CSV and JSON exports byte-identical across language settings. Operator-confirmed goal completion is revision-bound, stops scheduling, and is retained in the archived report. The gateway handler verified stale-evidence rejection, and Chromium and the CLI verified completion. Case notification overrides are isolated and can inherit the gateway setting. A running gateway verified that a manually refreshed incident increase was queued without a recipient and that a later increase reached authenticated Tidepool. An isolated gateway restart verified that authenticated Tidepool reconnects retry eligible queued Sentinel receipts and save the final outcome. Concurrent reconnect tests cover duplicate suppression. Older queue entries without a Sentinel receipt remain in the regular notification workflow.                                                                                                                                                                     |

### Cross-worker and exact detection evidence

Workers can find and read saved observations and review traces within the
assigned case and revision. Trace search can retrieve selected saved step
indices for one exact assignment. Saved traces retain the tool, target, outcome,
and applicable source citations. Successful pinned graph trace, impact, and
path reads retain a bounded output excerpt and a digest of the returned result.
Exact step lookup recovers this evidence within the saved case revision and records the referenced review on the worker trace. Broad worker searches exclude their own assignment while leaving peer traces discoverable. The gateway fixtures prove same-revision reads,
reuse through a current-revision assignment ID, and archived lineage in
Tidepool. A new task can cite multiple completed worker results or saved model reviews
plus exact upstream evidence. Each worker source must independently support
the target and remains a prerequisite. The gateway and Tidepool regression
verifies two worker results and an alert on one assignment, plus archived
lineage. The mixed raw-result and model-review regression verifies both provenance edges and their prerequisites. A pinned worker fixture independently retrieves the exact observation and review content through read-only tools while rejecting out-of-scope reads. Reopened tasks recover current prerequisite IDs and preserve old citations in the archive. Reopened assignments reattach raw worker citations when the current evidence still supports the target and the new prerequisite reused the exact bytes. Tests verify current IDs, zero source attempts, cross-revision access rejection, and the new provenance edge. A changed result or a saved model review remains attributable to its original revision. After a prerequisite reruns, a fresh planning round can attach the validated current result to the existing dependent. The regression verifies the exact new input, one attachment after duplicate delivery, preserved prerequisites and archived lineage, and exclusion of a completed source outside those prerequisites. One planner response can attach evidence to an existing prerequisite and create a new dependent. The regression verifies the attachment was recorded before the dependent claim and that a missing cited review leaves both changes unapplied.

Each exact check below uses the same selector for saved alert retrieval and
Sigma export. The fixtures verify selector behavior on normalized evidence.
Deployment routing and original source collection are tracked separately.

| Exact check | Local evidence and remaining coverage |
| --- | --- |
| CloudTrail logging stopped | Adapter replay and gateway citation cover a successful stop. Coverage after logging stops depends on retained external evidence. |
| CloudTrail audit configuration changed | Raw replay covers all seven exact mutation selectors and excludes denied, read-only, partial-error, wrong-service, and unrelated records. Change significance requires comparison with the approved configuration. |
| Kubernetes RBAC binding changed | Adapter replay covers all ten resource and operation pairs. Effective access and approval require binding, role, and subject evidence. |
| Kubernetes RBAC role changed | Replay verifies Role and ClusterRole mutations on the primary resource and excludes observed dry-runs and failed requests. Resulting access requires separate evidence. |
| Kubernetes NetworkPolicy changed | Replay verifies exact successful API mutations and excludes observed dry-runs, subresources, and read-only requests. Persistence and enforcement require separate evidence. |
| Kubernetes validating admission webhook configuration changed | Raw metadata replay verifies five exact primary-resource mutation actions and excludes failed and dry-run requests. The resulting admission behavior requires separate evidence. |
| Kubernetes mutating admission webhook configuration changed | Raw metadata replay verifies five exact primary-resource mutation actions without retaining webhook configuration bodies. The resulting admission behavior requires separate evidence. |
| CloudTrail IAM policy changed | Adapter replay covers all fourteen allowlisted actions. Effective access and approval require policy and identity evidence. |
| CloudTrail IAM access key created | Raw replay verifies successful creation and excludes failed or read-only records. The normalized alert omits credential material and target username. |
| CloudTrail IAM access key set active | Raw replay verifies an exact successful request to set status to Active. The prior key state requires independent evidence. |
| Entra directory role granted | Replay covers three successful grant actions with failure and eligibility controls. An administrative scope encoded solely in modified properties needs a representative source record. |
| Windows privileged group grant | Adapter replay covers Windows group event IDs and canonical privileged group SIDs. A grant alone provides no evidence of subsequent use. |
| Zeek SSH guessing notice | Adapter replay distinguishes the notice from ordinary connections. Login outcomes require authentication evidence. |
| Windows auditing removed | Exact raw replay covers success-only, failure-only, and combined auditing removal. The resulting policy requires separate evidence. |
| Windows scheduled task created or updated | Raw Winlogbeat replay covers events 4698 and 4702 with the required provider and channel. Task paths, commands, and account names are omitted. Task execution requires separate evidence. |
| Windows Security log cleared | Winlogbeat replay checks event ID, channel, and provider. A local gateway retrieved and cited the saved alert. The cleared content requires an independent copy. |
| Windows Exploit Protection block | Replay covers fourteen supported mitigation actions and rejects audit-only, wrong-provider, and unblocked font records. Related activity requires host evidence. |
| Defender Controlled Folder Access block | Replay covers both enforced outcomes and excludes audit-mode events. The scope of related activity requires host evidence. |
| Defender real-time protection disabled | Replay distinguishes disablement from enablement and generic configuration changes. Duration requires subsequent status evidence. |
| Defender remediation failed | Replay distinguishes standard and critical failures from successful response events. Later remediation success requires separate evidence. |
| Defender malware detected | Replay distinguishes a detection from remediation outcomes. The alert does not establish execution. |
| Defender Attack Surface Reduction block | Replay distinguishes block mode from audit mode. Related activity requires host evidence. |
| Defender Network Protection block | Replay distinguishes a block from audit mode and other Defender alerts. The outcome of other traffic remains separate. |
| Defender Tamper Protection block | Validated provider replay identifies event 5013 and excludes unrelated configuration changes. |
| CloudTrail GuardDuty detector reduced | Replay covers successful detector deletion and disabling updates. It excludes failed requests and updates that leave protection enabled. |
| CloudTrail KMS key disabled | Raw replay verifies the exact successful DisableKey action without retaining the key identifier. Current key state and dependent services require separate evidence. |
| CloudTrail KMS key deletion scheduled | Raw replay verifies the exact successful ScheduleKeyDeletion action. A scheduled request does not establish deletion or data loss. |
| CloudTrail KMS key policy written | Raw replay verifies the exact successful PutKeyPolicy action without retaining the policy document or key ID. Assessing effective access requires separate policy and grant evidence. |
| CloudTrail Macie disabled | Raw replay verifies the exact successful DisableMacie request and excludes failed or duplicate calls. Current monitoring state requires separate evidence. |
| CloudTrail Macie paused | Raw replay verifies the exact successful UpdateMacieSession request with status PAUSED and excludes enabled or malformed updates. |
| CloudTrail S3 bucket Block Public Access removed | Raw replay verifies the exact successful bucket-level removal action without retaining the bucket name. Effective public exposure requires separate policy evidence. |
| CloudTrail EC2 EBS snapshot public-access block disabled | Raw replay verifies the exact successful regional account-level disable action and excludes dry runs. Individual snapshot permissions require separate evidence. |
| CloudTrail EC2 AMI public-access block disabled | Raw replay verifies the exact successful regional account-level disable action and excludes dry runs. Individual image permissions require separate evidence. |
| CloudTrail Security Hub CSPM disabled | Raw replay verifies the exact successful DisableSecurityHub action. Confirming resumed or continuing coverage requires current service evidence. |
| CloudTrail Security Hub standards disable requested | Raw replay verifies the exact successful BatchDisableStandards action without retaining subscription ARNs. Resulting subscription state and shared-control coverage require separate evidence. |
| CloudTrail AWS Config recorder reduced | Replay covers successful recorder stoppage and deletion. It excludes failed and unrelated requests. |
| Entra Conditional Access policy changed | Replay covers successful exact update and deletion activities. Policy effects and approval require separate evidence. |
| Entra authentication policy changed | Replay covers successful authentication methods, strength, and security defaults mutations. Ambiguous targets retain tenant-level evidence. |
| Entra application permissions granted | Raw replay verifies app-only role assignments, delegated permission grants, and application consent as distinct actions. Effective access requires separate grant evidence. |
| Entra service principal credential added | Diagnostic and table replay verify the exact successful addition action. Credential use requires subsequent sign-in evidence. |
| Entra service principal credential removed | Diagnostic and table replay verify the exact successful removal action. Whether other credentials remain requires separate inventory evidence. |
| Entra application certificate or secret management changed | Replay verifies documented label variants with separate failure and generic-update controls. The event identifies a management change. Its exact effect requires independent evidence. |

Case inventories can retain typed domains, IPs, services, applications, and
endpoints. Explicit parent IDs produce validated `contained_in` graph paths
in saved case provenance and shared inventory reads. Impact analysis still
uses dependency links. Hierarchy declarations belong to the source case.

Finding and passive traffic review queues refill as completed work frees
capacity. Fixtures verify that tasks beyond the initial finding and traffic
limits are reached and that holds do not consume review slots. A large finding
can still schedule follow-ups after its worker result is compacted, provided
the exact pinned graph facts reproduce the recorded digest. Shared topology
changes create evidence reviews and scoped endpoint traces. The replay verifies
reopening on a changed source digest, removal from active work when evidence
is withdrawn, and retention of the original observation and source snapshot.

Bounded trace and impact observations retain a connected sample with exact IDs,
full graph counts, and an explicit truncation flag. Oversized graph records no
longer discard the structured observation.

Native authentication failure bursts, success after failures, authorization
denial bursts, and egress denial bursts have independent positive and negative
tests. They correlate the configured asset and subject. The incident layer can
then connect isolated alerts from directly dependent assets in the same case
when they share an exact subject, fit the time window, and carry independent
evidence across distinct signal classes. A replay verifies saved membership,
links to both canonical assets, and a review scoped to the second asset. It
excludes unrelated assets, subjects, shared evidence and out-of-window
alerts without a matching session reference. For different subjects, a trusted
normalized event or alert can supply `sessionReference` in the form
`session:` followed by 64 lowercase hexadecimal characters. Collectors should
derive it from an authority-scoped, non-secret session identifier. Linked
assets must agree on the full reference. Sentinel keeps the timing and
evidence requirements and records that the candidate used a shared reference.
A multi-event detector burst carries a reference only if all contributing
events share it. CloudTrail derives an opaque reference for documented AWS
STS assumed-role identifiers, scoped by the owning account, principal, temporary
access key ID, and credential creation date. It emits neither the key ID nor
credential values. A replay connects a unanimous authorization-denial burst
with an IAM policy change on related case assets and excludes mixed credentials,
long-term keys, and incomplete identity records.
[AWS CloudTrail identity fields](https://docs.aws.amazon.com/awscloudtrail/latest/userguide/cloudtrail-event-reference-user-identity.html)
For classified web telemetry, the existing normalized JSONL ingestion accepts
`web_enumeration_observed`, `web_probe_observed`, and
`web_authentication_observed` with a collector-supplied opaque session reference.
Sentinel emits a review alert when all three occur in that order on the same
case asset and session within five minutes. It deduplicates events and retains
the ordered evidence IDs. The normalized detector and both Sigma exports have
local replay or structural coverage. External SIEM evaluation is separate.

An identity-only link uses a matching `identity:` reference. CloudTrail derives
it from the owning account and immutable IAM user principal ID. The linked-asset
replay verifies different reported subjects, excludes mixed identities and
conflicting session references, and recovers exact alert membership from the
matching saved revision. Subject-only links are recorded as
`shared_reported_subject` with `subject_authority_unverified`. Planner inputs,
worker reviews, provenance and incident exports expose this distinction. The
existing incident IDs and alert membership remain stable. If an alert names a session, that explicit session
is the join key. Additional collectors need documented authority-scoped ID
fields before emitting references. A completed linked-incident review can schedule an impact follow-up for each in-scope asset, with the incident review as prerequisite. The regression verifies both case-wide follow-ups and a focused review limited to the secondary asset. When multiple completed incidents support the same impact task, Sentinel records each incident in its evidence and provenance. The replay verifies two incidents on one task per asset and idempotent delivery. A store regression verifies that evidence attachment waits for a running impact lease to finish, then preserves the committed result and prerequisites.

Shared findings retain the reporting snapshot digest and the original affected
asset. Tidepool can reopen the supporting evidence after the source publication
changes. Its exact source lookup validates the case, digest, and asset-to-finding
relationship, and rejects missing or mismatched source evidence. Shared nodes that carry inherited topology provenance are excluded as independent relationship sources. A replay verifies that withdrawal of the original edge clears it even when another case has republished its overlay, while the original archive remains readable.

Controls can cite dated verification evidence through a `verifies` link.
A finding distinguishes no linked control, unverified, pass, fail, and stale
coverage. The latest eligible record controls the result, with failure winning
a same-time tie. Assessments retain the evaluated state in history. A replay
shows that expiry alone creates a new revision and triggers a stale-control
review based on the exact evidence. Saved reports export the evaluated control,
state, source evidence ID, observation time, and validity period. Completing
the assessment preserves the original control evaluation time. Later revisions record changes in control state or selected evidence and expose both states and exact evidence IDs in Markdown. Additional
checks use operator-provided records with explicit outcomes and validity periods. A failed record prioritizes the affected finding and queues review of its exact source after the verification worker confirms it. An expired record also makes an otherwise skipped low- or medium-severity finding eligible. The resulting verification cites the expired evidence and preserves the archived passing result.

Normalized authentication failures can also carry an opaque, collector-issued
`sourceReference` scoped to its authority and tenant. Sentinel detects failures
against five distinct accounts from that source on one case asset in under five
minutes, retaining one exact evidence ID per account. Local fixtures and CLI
replay cover repeats, mixed sources, expiry, and duplicate delivery. Sigma
structure is verified locally. The existing Entra collector derives the source
reference from the tenant and reported registered device GUID for interactive
sign-ins in diagnostic and Log Analytics records. It omits the raw device ID
and source IP. The CLI replay verifies production-format input connects five
distinct accounts to one alert and rejects duplicate delivery. Production
routing and backend evaluation remain separate. A strictly later successful
sign-in on the same asset and device for one of the five cited accounts
produces a separate review alert with all six evidence IDs. Local replay
verifies the sequence and exclusions. The Sigma alert selector matches the
correlated Sentinel output.
Tidepool can reopen the exact five-failure source from the retained revision,
even when it falls outside the initial graph sample. The same success alert
in a later revision has no source link if that revision lacks the failures.
[Microsoft Entra device schema](https://learn.microsoft.com/en-us/graph/api/resources/devicedetail)

One verification record can support more than one finding. Sentinel keeps one
evidence review per record and links all applicable completed verification
workers to it. Replay verifies both live and archived worker links and confirms
that supplemental provenance preserves the existing dependencies and lease.

A pinned worker can reopen a shared relationship by its local evidence ID and
reporting case. The exact archived digest and original directed edge are
required. The worker sees the cited relationship and endpoints. Its trace
records both exact source references for later review.

Pinned workers can find peer findings for an exact local asset with
`sentinel_shared_asset_links` and `includeFindings: true`. A worker may use
`sentinel_shared_finding_source` to open the reporting case's exact finding
and supporting evidence from a digest returned in the same turn. The
regression replaces the peer publication and recovers the original evidence.
It rejects tuples from a different case, asset, page, or turn, as well as
symlinked archive files and directories. The saved read trace retains the
source digest for archive audit.

Authenticated Tidepool can look up an exact asset ID in one source case's
current, archived, and quarantined snapshots, even when the operator starts
without a digest. The lookup paginates by digest and reports unavailable
snapshots. A loopback WebSocket test verifies authentication, exact asset and
case matching, and reopening a quarantined snapshot by its returned digest.

The adaptive coordinator fills available case and gateway slots with independent
reviews. A due planning round waits for the running batch to commit and takes
priority over starting more reviews. A concurrent replay proves the two-worker
case cap, planner access to both committed observations, and cancellation and
stale-result rejection for each worker on a newer revision. An expired stored
lease cannot dispatch a duplicate while its provider call is still active.
When gateway capacity is full, waiting cases receive the next available slot
in request order. The reservation fixture verifies that a completing case
yields to a waiting peer and that cancelled or expired waiters release their
turn. A sustained multi-case gateway replay remains open.

Each dispatched model planning attempt records the SHA-256 of its final
prompt and the IDs that survived the input budget. Worker source entries
distinguish embedded results and review summaries from ID-only references.
Attempt history and the provenance JSON export retain that manifest across
restarts. A loopback model confirmed that the persisted digest matched the
actual gateway request. After restarting the isolated gateway, the
authenticated Tidepool export returned that digest and the source
observation's `prompted` edge. A separate regression covers a result too large to
embed and confirms that an exact saved target beyond the preview can still
support a scoped assignment with the worker result as a prerequisite.
A superseded attempt that never reached dispatch has no input manifest.

The planning attempt also records up to 32 tool reads in call order, with
exact source IDs and result digests when available. Raw queries and tool
response bodies are omitted. Source snapshot references in those receipts
protect the exact archive in case audits. A local model fixture verifies a
planner tool response against the stored digest, and the regression verifies
an oversized result referenced by ID can still support a scoped follow-up.

The planner can cite an exact peer finding it opened during its planning turn
on an impact or trace assignment for the matching local asset. Task history
and provenance retain the reporting case, finding, asset, and snapshot
digest. The assigned follow-up worker can reopen that source with its live
review lease. A loopback gateway replay saved the worker's exact read trace,
preserved the historical citation, and expired the live citation after the
matching alias was removed. Authenticated Tidepool can reopen the exact
finding from a live or historical task or its provenance node. The gateway
fixture checks the historical export and rejects a mismatched reporting asset.
After restarting the gateway, an authenticated WebSocket reopened the original
archived finding and its supporting record using the digest from that export.

When a completed investigation carries forward, Sentinel rechecks each peer
finding against the exact retained source and the new pinned local graph. The
store accepts only citations already on the same prior investigation. A
loopback gateway replay retained the still-valid citation and preserved both
original citations in history after removing one matching alias. After restart,
authenticated Tidepool showed the retained current citation, both historical
citations, and reopened the exact surviving source digest. Each advancement
checks up to 32 uncached archives. The gateway persists completed checks and
holds the new plan until all relevant citations have been verified. A
33-archive replay interrupted the first gateway after it staged 32 results.
The restarted gateway verified the last archive and published all 33
citations. The runtime regression also verifies result reuse after
an unrelated inventory revision and preserves a valid citation on a queued
investigation explicitly assigned by an operator.

Queued and running model assignments carry their approved prerequisite
chains into a new revision. Reissued work receives a new lease and exact
evidence is checked again. The rollover regression rejects an old lease and
an unapproved dependency change. It also checks that a child with a missing
prerequisite and a task held for retirement stay out of the new plan.
Rollover checks for concurrent changes to the prior queue at commit. A
dependency approval made during rollover causes the new plan to be rebuilt
from the committed prerequisites.

Exact worker-to-worker trace reads retain the source task, evidence revision
and the indices actually returned after paging. A loopback gateway replay
verified a target read prompting an evidence review, followed by a second
worker reopening the exact saved step. Typed same-revision provenance links
resolve independently of imported graph IDs. Within the saved revision,
later planner rounds receive the exact delivered IDs as structured
model-review evidence. A citation keeps the source task as a prerequisite
and must still match a linked evidence node in the pinned graph. Omitted
neighbors cannot supply that citation through graph proximity alone. The
planner input manifest records which delivered IDs survived prompt budgeting.
When a model assignment carries to a new revision, the original source task,
evidence revision and saved step index carry with it only if the exact target,
evidence record and direct relationships still match. The current task
retains that provenance without presenting the original review as a current
worker result. A running gateway and a scoped regression verified retention
after an unrelated graph change and invalidation after the evidence changed.
The active leased worker can reopen that exact historical citation with
`sentinel_prior_assigned_evidence`. The tool revalidates the original review
step and both graph revisions, then returns the authorized evidence and its
direct relationships. The gateway replay verified the worker reopening the
original revision and recording the read.
Later planning rounds receive revalidated carried citations. A planner can
copy the exact historical tuple and cite its current carrier task as a
prerequisite. The gateway rejects tuples absent from the delivered prompt
and records the delivered tuple in the planning input manifest.
The downstream assignment stores the exact original receipt and its
completed carrier prerequisite. A dependency approval cannot detach that
carrier. On a later evidence revision, the gateway revalidates the original
receipt against the new graph before carrying it forward again.
Mixed-evidence assignments can cite exact historical receipts on one or more
worker-result sources alongside ordinary worker results and model reviews.
Each source must independently support the scoped target and remains an
explicit prerequisite.
Operator takeover preserves a revalidated historical receipt when either a
queued or completed assignment carries into another evidence revision.
Approved prerequisite chains also carry across an operator takeover. Each
prerequisite must still qualify in the new revision. If a chain cannot be
rebuilt, the assignment is recorded as unavailable. A takeover increments
the queue watermark so a concurrently staged rollover must rebuild the plan
using the saved ownership and prerequisites.
When an approved prerequisite returns, the gateway can resume that exact
operator assignment from its saved unavailable event. It rebuilds the
approved chain with fresh leases. Cancelled, failed, or retired prerequisites
continue to block recovery.

A completed depth-one evidence trace can satisfy equivalent queued work for
the exact same evidence node and pinned revision. Sentinel checks the
committed source digest, task requirements and prerequisites before marking
the target complete with zero worker attempts. The resulting history entry
records why the fact qualified. Tidepool links the satisfied task to the
exact source observation. A gateway fixture verified dependent release and
rejection of unrelated, duplicate and stale input.

During a leased workflow review, a worker can publish its staged result with
`sentinel_publish_workflow_observation`. A peer reviewing the same asset in
the same case revision can list and open the exact observation through
`sentinel_intermediate_workflow_observation`. The published record retains
the source task, target, revision, live tool step and result digest. It
does not finish the source review. A two-worker gateway fixture verified exact
retrieval while the source review was still running. After interruption, a
fresh process recovered the cited record in the Tidepool provenance export.

Workers can stage exact asset, alias, and relationship observations with
`sentinel_submit_asset_discovery` after reading the supporting evidence
from their assigned target. The observations reference the source case,
assignment, evidence revision, snapshot digest and exact evidence record.
Operators review, approve or withdraw them in the case's Asset discoveries
panel. Approval publishes a shared record alongside existing inventory.

Workers find approved records with `sentinel_shared_asset_discoveries`.
The gateway requires a unique identity match to the current target and
rechecks the reporting inventory. A corrected or withdrawn source stops
appearing in future reads. Saved consumer revisions retain their exact
source citations. The two-case gateway regression verifies approval,
idempotent submission, ambiguous identity, a downstream follow-up, and
historical provenance after correction.

Opening either Entra alert can resolve its exact counterpart from the
selected revision. If the fan-out has multiple distinct matching successes,
Tidepool leaves the out-of-sample candidates unexpanded.
