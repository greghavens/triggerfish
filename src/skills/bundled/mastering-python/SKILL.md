---
name: mastering-python
version: 1.0.0
description: >
  Python development patterns for Triggerfish. Covers the three places Python
  actually runs: scripts in the agent's exec workspace via run_command, Python
  script custom tools, and Python MCP servers. Includes data-processing,
  testing, and classification guidance. Triggerfish has no Python plugin
  runtime; plugins are TypeScript. Use when writing Python for Triggerfish.
author: Triggerfish
tags:
  - python
  - exec
  - mcp
category: development
classification_ceiling: INTERNAL
---

# Mastering Python for Triggerfish

Triggerfish does not embed a Python interpreter for agent code, and there is no
Python plugin runtime. Plugins are TypeScript `mod.ts` modules (see the
`integration-builder` skill). Python runs as an ordinary host process through
`python3` (whatever version is installed on the gateway host's `PATH`) in three
places:

| Where              | How it runs                                                             | Use it for                                  |
| ------------------ | ----------------------------------------------------------------------- | ------------------------------------------- |
| Exec workspace     | `run_command` runs a shell command such as `python3 script.py`          | Writing, running, and debugging scripts     |
| Custom script tool | `custom_tool_manage` with `kind: "script"` and `language: "python"`     | A small reusable tool the owner defines     |
| MCP server         | An `mcp_servers` entry whose `command` is `python3`, `python`, or `uvx` | A long-lived tool server with its own tools |

Standard-library Python always works. Third-party packages work only if they are
installed for that `python3` on the host.

## Python in the Exec Workspace

The write→run→fix loop uses the exec tools: `write_file` to create the script,
`run_command` to run it, `read_file`/`edit_file` to fix it.

```
write_file({ path: "report.py", content: "..." })
run_command({ command: "python3 report.py input.json" })
→ [exit code: 0, 42ms]
  <stdout text>
  [stderr] <stderr text, only when there is any>
```

`run_command` returns plain text, not JSON: a first line with the exit code and
duration, then stdout, then stderr prefixed with `[stderr]`.

What the command sees:

- **Working directory**: the active workspace (or the `cwd` you pass, which must
  stay inside it). Use workspace-relative paths
- **Environment**: cleared and rebuilt from a short allowlist (`PATH`, `USER`,
  `LANG`, `LC_ALL`, `LC_CTYPE`, `TZ`, `TMPDIR`, `TERM`, and a few display and
  Deno variables), plus proxy variables when the tool egress proxy is active.
  `HOME` is set to the workspace. API keys and other secrets from the gateway
  environment are not passed through
- **Exit codes**: a non-zero exit is still a successful tool call. Read the
  `[exit code: N, ...]` line and any `[stderr]` text to see whether the script
  failed
- **Classification**: the platform classifies each `run_command` call by the
  resources the command names (file paths, configured integration CLIs, GitHub
  URLs), not by anything the script prints

Keep scripts self-contained: read input files from the workspace, write results
to stdout or to a workspace file, and exit non-zero on failure.

```python
import json
import sys


def main(path):
    with open(path) as f:
        data = json.load(f)
    summary = summarize(data)
    print(json.dumps(summary, indent=2))
    return 0


def summarize(data):
    """Pure function: easy to test without any I/O."""
    items = data.get("results", [])
    return {"total": len(items), "active": sum(1 for i in items if i.get("active"))}


if __name__ == "__main__":
    if len(sys.argv) != 2:
        print("usage: python3 report.py <input.json>", file=sys.stderr)
        sys.exit(2)
    sys.exit(main(sys.argv[1]))
```

## Python Custom Tools

The active owner can define a Python script as a custom tool with
`custom_tool_manage`, then run it by name:

```
custom_tool_manage({
  action: "define",
  name: "custom_word_count",          # must match custom_[a-z][a-z0-9_]{0,47}
  kind: "script",
  language: "python",
  source: "import json\nargs = json.loads(os.environ['CUSTOM_TOOL_INPUT'])\nprint(len(args['text'].split()))",
  description: "Count words in text"
})

custom_tool_manage({ action: "run", name: "custom_word_count", input: { text: "a b c" } })
→ {"exitCode":0,"stdout":"3\n","stderr":""}
```

How a script tool runs:

- The gateway runs `python3 -c` with your source on the gateway host, not in the
  agent workspace. `os` is already imported
- Input arrives as JSON in the `CUSTOM_TOOL_INPUT` environment variable: the
  `input.args` value when present, otherwise the whole `input` object
- The environment is cleared and rebuilt from the same allowlist as
  `run_command`, plus `CUSTOM_TOOL_INPUT` (and proxy variables when the tool
  egress proxy is active). API keys and other gateway secrets are not passed
  through
- `HOME` and the working directory are a private `custom-tool-home` directory
  under the Triggerfish base directory, not the gateway user's home. Packages
  installed with `pip install --user` for the gateway user are not found, and
  the run fails if that directory is not private (no group or other permissions)
- Source is limited to 32,768 characters. The result returns at most 64 KiB of
  stdout and 8 KiB of stderr
- Only the active owner can define, run, or remove custom tools

## Python MCP Servers

`python3`, `python`, and `uvx` are in the default MCP stdio command allowlist,
so a Python MCP server is configured like any other:

```yaml
mcp_servers:
  my-python-server:
    command: uvx
    args: ["my-mcp-server"]
    classification: INTERNAL
```

Always set `classification`. A server without a valid classification is
registered as UNTRUSTED, and the MCP gateway rejects every call to its tools.
The configured classification is attached to the server's results and drives
session taint.

## Classification

There is no Python SDK for labeling output. Classification comes from the
platform: the resources a `run_command` call targets, or the MCP server's
configured `classification`. Tool output can never lower it. A tool result whose
JSON carries a valid `_classification` field can only raise session taint. When
you choose a classification for an MCP server, choose the lowest level that fits
the data it returns:

| Level          | When to Use                                                  |
| -------------- | ------------------------------------------------------------ |
| `PUBLIC`       | Publicly available data (weather, stock prices, public APIs) |
| `INTERNAL`     | Internal project data, non-sensitive configs                 |
| `CONFIDENTIAL` | User PII, private messages, API responses with personal data |
| `RESTRICTED`   | Encryption keys, financial records, compliance data          |

## Data Processing Patterns

The standard library covers most transforms. Reach for `pandas` or `numpy` only
when they are installed on the host and the job needs them.

### JSON Processing

```python
import json

def transform_api_response(raw):
    """Parse and reshape JSON API data."""
    data = json.loads(raw) if isinstance(raw, str) else raw
    return [
        {"id": item["id"], "name": item["name"], "status": item["status"]}
        for item in data.get("results", [])
        if item.get("active", False)
    ]
```

### Date Handling

```python
from datetime import datetime, timedelta

def recent_items(items, hours=24):
    """Filter items created in the last N hours."""
    cutoff = datetime.utcnow() - timedelta(hours=hours)
    return [
        item for item in items
        if datetime.fromisoformat(item["created_at"].rstrip("Z")) > cutoff
    ]
```

### CSV Processing

```python
import csv
import io

def parse_csv_response(csv_text):
    """Parse CSV text into list of dicts."""
    reader = csv.DictReader(io.StringIO(csv_text))
    return list(reader)

def to_csv(records, fields):
    """Convert list of dicts to CSV string."""
    output = io.StringIO()
    writer = csv.DictWriter(output, fieldnames=fields)
    writer.writeheader()
    writer.writerows(records)
    return output.getvalue()
```

### Aggregation

```python
from collections import Counter, defaultdict
from datetime import datetime
from statistics import mean, median

def summarize_issues(issues):
    """Aggregate issue data without pandas."""
    by_status = Counter(i["status"] for i in issues)
    by_assignee = defaultdict(list)
    for i in issues:
        by_assignee[i.get("assignee", "unassigned")].append(i)

    ages = [(datetime.utcnow() - datetime.fromisoformat(i["created_at"].rstrip("Z"))).days
            for i in issues]

    return {
        "total": len(issues),
        "by_status": dict(by_status),
        "avg_age_days": round(mean(ages), 1) if ages else 0,
        "median_age_days": round(median(ages), 1) if ages else 0,
        "top_assignees": {k: len(v) for k, v in sorted(
            by_assignee.items(), key=lambda x: -len(x[1])
        )[:5]},
    }
```

## Error Handling

Report failures through the exit code and stderr so the caller can tell success
from failure:

```python
import json
import sys

def load_records(path):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, json.JSONDecodeError) as e:
        print(f"Input load failed for {path}: {e}", file=sys.stderr)
        sys.exit(1)
```

## Testing Python Code

Extract logic into pure functions and test them in the workspace with the
standard library's `unittest` (or `pytest`, if it is installed):

```python
# test_report.py
import unittest
from report import summarize

class SummarizeTest(unittest.TestCase):
    def test_counts_active(self):
        data = {"results": [{"active": True}, {"active": False}]}
        self.assertEqual(summarize(data), {"total": 2, "active": 1})

    def test_empty(self):
        self.assertEqual(summarize({}), {"total": 0, "active": 0})

if __name__ == "__main__":
    unittest.main()
```

```
run_command({ command: "python3 -m unittest test_report" })
```

## Common Mistakes

| Mistake                                                | Fix                                                                  |
| ------------------------------------------------------ | -------------------------------------------------------------------- |
| Writing a Python plugin                                | Plugins are TypeScript `mod.ts`; use a script, custom tool, or MCP   |
| Reading API keys from the environment in `run_command` | The exec environment does not carry secrets                          |
| Assuming a package is installed                        | Check with `python3 -c "import pkg"` first, or use the stdlib        |
| Treating a tool call as success                        | Check the `[exit code: N]` line (or `exitCode` for custom tools)     |
| Absolute paths outside the workspace                   | Use workspace-relative paths                                         |
| MCP server with no `classification`                    | Set one; unclassified servers are UNTRUSTED and their calls rejected |
| Catching `Exception` silently                          | Print the error to stderr and exit non-zero                          |
