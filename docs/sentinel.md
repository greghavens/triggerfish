---
description: Start a Sentinel assessment, connect findings to evidence, and share a report from Triggerfish.
---

# Use Sentinel

Sentinel is Triggerfish’s workspace for defensive security assessments. Use it
to bring inventory, findings, and supporting evidence into a case. You can trace
a finding to the systems it affects, review what changed since the last
assessment, and give the people doing the work a report they can follow.

A case is an ongoing investigation or review. Each saved evidence revision
records what the case contained at that point in time. Use the case name and
revision when sharing a finding or handing off an investigation.

## Choose how to start

- **Terminal chat**. Run `triggerfish chat`, type `/sentinel`, then enter
  `assessment start Review findings for the payments service` to start the
  main case. [Chat commands](#use-sentinel-from-chat)
- **CLI**. Run `triggerfish sentinel assess-start --case=payments --goal="Review findings for the payments service"`
  on the gateway host. [CLI walkthrough](#run-the-same-review-from-the-cli)
- **Tidepool**. Open **Sentinel**, select a case, and choose **Start assessment**.
  [Tidepool walkthrough](#start-an-assessment-in-tidepool)

The gateway runs the assessment. You can follow its progress in any of these
interfaces. Select the same case when you switch between Tidepool and the CLI.

## Start an assessment in Tidepool

Open **Sentinel** in Tidepool after connecting to the gateway.

1. Choose **New case**. Give the case a short identifier, such as `payments`,
   so you can select the same case from Tidepool or the CLI.
2. Open **Import inventory**, choose a format, and select your file. For a
   report or capture, enter a **Project ID** and reuse it when importing later
   results from the same source. Select **Preview import** to review the
   proposed changes, then **Apply reviewed import**.
3. Enter an **Assessment goal** and select **Start assessment**. A useful goal
   identifies the assets and the decision you need to make. For example,
   “Review high-severity findings for the payments service and identify the
   evidence needed before closing them.”
4. Review findings and worker activity as the assessment progresses. Use
   **Pause** while you evaluate a change in scope or wait for evidence. Use
   **Resume** when the case is ready to continue.

Start with the evidence you already have. An SBOM describes components and
dependencies. A SARIF or OSV-Scanner report adds findings. A HAR capture adds
HTTP observations. See the [import format reference](/sentinel-reference#import-inventory-captured-evidence-and-indicators)
for supported formats and examples.

## Browse assessments and inventory

Open **Case overview** to see assessment status. The **Saved assessment catalog**
searches case IDs, names, goals, and descriptions. Use **Manage categories** to
organize assessments, or **Archived assessments** to find an archive receipt by
case, run, or archive ID.

Open **Shared asset inventory**, then **Asset catalog** to browse published
assets by type or company. Expand a result to see its source case and aliases.
Use **Browse child assets** to follow that source's published hierarchy.

## Review a finding

1. In the findings table, search by finding title or ID, or filter by severity,
   affected asset, or task status. Use **By task** or **By asset** to group
   the filtered findings. In **By asset**, use the asset path to move between
   a selected asset and its parent branches.
2. Open a finding in the **Provenance graph**. Follow its links to the affected
   asset, the evidence that supports it, and the controls associated with it.
   Check the evidence before recording a decision.
3. Record your disposition and the reason for it. Include an evidence ID or a
   concise note about what someone should check next.
4. Use **Evidence revisions** to open an earlier revision and compare it with
   the current one. Review changes to findings and dispositions before
   publishing an update.

If an affected asset is a shared dependency, use an impact query to see which
other assets depend on it. Use a trace query to see how a finding, asset, or
piece of evidence is connected to the rest of the case.

## Search saved evidence

Select a case and evidence revision, then open **Search case evidence**. Pick
the evidence type and enter a search term, or leave the field blank to browse.
Select a result to read the saved record. To compare results, use **Include
another revision** to add a revision from the selected case or an approved
linked case.

For traffic, open **Traffic filters** to search by HTTP method, exact status
code, status class, byte range, or reviewed content. A byte-range search uses
the size recorded during import. Open a result to see its recorded metadata.

## Use Sentinel from chat

In a named Tidepool chat, type `/sentinel` to talk to Sentinel in that tab.
Sentinel asks what you want to assess or review. If you say “start an assessment,”
it asks which service or asset to cover and what you want to find out.
Type `/sentinel` again to return to the ordinary conversation.
In Tidepool Owner chat or a `triggerfish chat` session, type `/sentinel` to open a
fresh Sentinel conversation. `/sentinel status` shows the current mode. Type `/sentinel`
again to return to normal chat. Reconnecting starts a new chat mode session.
Assessments run in the gateway, so they continue when you close chat.

Type these commands as chat messages. In these examples, `payments-api` is an
asset ID and `F-17` is a finding ID from the published graph.

| Command | Use it to |
| --- | --- |
| `report` | Get an overview of findings and affected assets. |
| `coverage` | Find findings that need evidence or a control link. |
| `impact payments-api 2` | Follow two levels of dependencies back to affected assets. |
| `trace F-17 2` | See the records within two links of a finding. |
| `assessment status` | Check the main case’s progress and queue. |

To ask open-ended questions or use model-assisted planning and review, enable
model access in the gateway’s `triggerfish.yaml`, then restart the gateway.

```yaml
sentinel:
  allow_model_access: true
  model_worker_limit: 2
```

`model_worker_limit` controls how many background model calls Sentinel can run
at once across its cases. During a review, start by asking for the evidence
behind a specific finding. For example, “Which records support F-17, and who
owns the affected service?”

## Run the same review from the CLI

On the gateway host, run publication and assessment commands as the account
that runs the gateway. Use the same data directory as the service. This
example uses the named case `payments` and an existing Sentinel graph named
`payments.json`. See the [snapshot format](/sentinel-reference#snapshot-format)
to create a graph from your own records.

```sh
triggerfish sentinel report --input=payments.json
triggerfish sentinel publish --case=payments --input=payments.json
triggerfish sentinel assess-start --case=payments --goal="Review findings for the payments service"
triggerfish sentinel assess-status --case=payments
triggerfish sentinel assess-export --case=payments --format=markdown > payments-assessment.md
```

The first command reads the local file so you can review the findings before
publishing. After publication, select `payments` in Tidepool to open the same
case.

## Export and hand off the assessment

Choose a case and evidence revision in Tidepool. Download **Findings CSV** for
a triage queue, **Findings Markdown** for selected findings, or **Provenance
JSON** when the recipient needs the underlying records and links. Use the
investigation report to hand off the assessment as a whole.

Include the case name, evidence revision, and the decision you need from the
recipient. When new evidence arrives, refresh the assessment and review the
new revision so that your report reflects the evidence behind the decision.

The [Sentinel reference](/sentinel-reference) covers telemetry feeds,
dependency reviews, case archives, and web containment.
