# Sentinel attack plugins

Sentinel separates bounded, evidence-producing assessment tools from optional
heavy attack engines. The core tools stay small enough to run in an ordinary
assessment worker. Anything that needs a large external binary, a long-running
service, or host-level state changes lives in a framework plugin.

The engine plugins live in the separate
[Reef registry](https://github.com/greghavens/reef-registry) under `plugins/`,
not in the Triggerfish docs tree. Install and enable them through the normal
plugin flow before using `sentinel_plugin_list`.

## What stays in core

| Capability | Why it stays in Sentinel |
| --- | --- |
| One-asset port scan, TLS, DNS, crawl, content discovery, raw TCP/UDP | Bounded per-assignment work that is useful in almost every assessment. |
| HTTP sessions, probe comparison, OAST callbacks, auth tests | Directly tied to finding confirmation and evidence quality. |
| ATT&CK technique execution | The runner is small; it records the command and reads defense coverage. The technique catalog can be a plugin or skill. |
| Cloud metadata, LDAP/SMB/Kerberos reachability, email posture | Cheap checks that establish whether a deeper plugin run is worth it. |
| Finding attachment, retests, tier grants, budgets | Sentinel's review model; plugins should not own them. |

## What moves to plugins

| Plugin | Tools | Why it is not default Sentinel |
| --- | --- | --- |
| `masscan` | `scan`, `version` | Internet-scale scanning is not case-scoped and can be very loud. |
| `password-cracking` | `identify`, `hashcat`, `john`, `version` | Heavy optional binaries, GPU/CPU contention, and no graph semantics. |
| `c2` | `start`, `status`, `list`, `agents`, `task`, `results`, `stop` | A long-running tasking service, not a single assessment step. |
| `persistence` | `install`, `remove`, `status` | Writes host configuration and needs environment-specific cleanup. |
| `evasion` | `encode`, `obfuscate_command`, `amsi_bypass`, `sleep_jitter` | Deterministic payload helpers that change faster than the core tool surface. |

## Grey areas kept in core for now

| Capability | Decision | Reason |
| --- | --- | --- |
| Atomic Red Team catalog | Keep the `sentinel_technique_run` runner; move the catalog later | The runner is small; the dataset is large and versioned. |
| Kerberoast / AS-REP hash extraction | Keep `sentinel_identity_check`; add a plugin for hash extraction | Reachability is cheap; extraction needs impacket or equivalent. |
| Cloud enumeration | Keep `sentinel_cloud_check`; add a plugin for bucket/identity enumeration | Metadata reachability is cheap; enumeration expands quickly. |
| Phishing campaigns | Plugin, not core | Campaign state, SMTP credentials, and recipient lists are separate concerns. |
| Lateral movement | Plugin, not core | Protocol-specific execution and cleanup are environment-heavy. |
| Wireless | Plugin, not core | Hardware and OS coupling. |

## Plugin availability in Sentinel

`sentinel_plugin_list` shows eligible enabled plugin metadata for the assigned
host. Plugin execution through Sentinel is disabled because the gateway cannot
enforce the destination of a plugin operation or cancel a running executor.
