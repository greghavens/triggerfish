/** Active pentest and red-team tools exposed to leased Sentinel workers. */
import { dirname } from "node:path";
import type { ToolDefinition } from "../core/types/tool.ts";
import { readSentinelAssessment } from "../sentinel/assessment_store.ts";
import { canFlowTo } from "../core/types/classification.ts";
import { decodePluginToolName } from "../plugin/namespace.ts";
import type { PluginRegistry } from "../plugin/registry.ts";
import { redactCredentialText } from "../core/logger/redactor.ts";
import {
  attackTierGranted,
  isSentinelAttackTool,
  readSentinelAttackPolicy,
  type SentinelAttackTier,
  type SentinelAttackToolName,
  sentinelAttackToolPolicies,
  takeSentinelAttackBudget,
  withSentinelAttackConcurrency,
} from "../sentinel/attack_policy.ts";
import {
  readSentinelAttackEvidence,
  readSentinelAttackEvidenceBody,
  recordSentinelAttackEvidence,
  type SentinelAttackEvidence,
  type SentinelAttackEvidenceKind,
} from "../sentinel/attack_evidence.ts";
import {
  checkCloudMetadata,
  inspectTlsEndpoint,
  probeRawEndpoint,
  queryDnsRecords,
  runBoundedProgram,
  type SentinelCloudProvider,
  type SentinelDnsRecordType,
  sentinelDnsRecordTypes,
} from "../sentinel/attack_network.ts";
import {
  closeSentinelHttpSession,
  compareHttpObservations,
  crawlSite,
  createSentinelCookieJar,
  createSentinelHttpSession,
  discoverContent,
  type HttpExchange,
  listSentinelHttpSessions,
  performHttpExchange,
  readSentinelHttpSession,
  redactHttpHeaders,
  testCredentials,
  updateSentinelHttpSession,
} from "../sentinel/attack_http.ts";
import {
  emailDnsPosture,
  kerberosKdcCheck,
  ldapRootDse,
  smbSessionCheck,
  smtpPosture,
} from "../sentinel/attack_identity.ts";
import {
  listSentinelOast,
  readSentinelOast,
  startSentinelOast,
  stopSentinelOast,
} from "../sentinel/attack_oast.ts";
import { locateSentinelCase } from "../sentinel/cases.ts";
import { openSentinelPentestStore } from "../sentinel/pentest.ts";
import {
  assignedTarget,
  type Scope,
  targetHost,
} from "./sentinel_pentest_tools.ts";
import { scanNetworkTarget } from "./tools/executor/executor_network.ts";

const requestId = {
  type: "string",
  description: "Exact request UUID for this operation",
  required: true,
} as const;

const timeoutMs = {
  type: "integer",
  description: "Operation timeout in milliseconds (100–60000)",
} as const;

const action = (values: readonly string[], description: string) => ({
  type: "string",
  description,
  enum: values,
} as const);

export const sentinelAttackTools: readonly ToolDefinition[] = [
  {
    name: "sentinel_http_request",
    description:
      "Open a bounded HTTP session or send one stateful request with a cookie jar, optional redirects, and saved evidence. Header values may use {{secret:name}}; recorded headers are redacted. Required operator approval applies to non-idempotent methods.",
    parameters: {
      action: action(
        ["create", "request", "list", "close"],
        "Session or request operation, default request",
      ),
      sessionId: {
        type: "string",
        description: "Exact session ID from create or list",
      },
      url: {
        type: "string",
        description: "Exact HTTP(S) URL on the assigned asset for a request",
      },
      method: {
        type: "string",
        description: "HTTP method (default GET)",
        enum: ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"],
      },
      headers: { type: "object", description: "Optional request headers" },
      body: {
        type: "string",
        description: "Optional request body (up to 64 KiB)",
      },
      followRedirects: {
        type: "boolean",
        description: "Follow bounded same-asset redirects (default false)",
      },
      maxRedirects: {
        type: "integer",
        description: "Maximum redirects from 0 to 8 (default 5)",
      },
      timeoutMs,
      requestId,
    },
  },
  {
    name: "sentinel_probe_compare",
    description:
      "Compare two saved probes or attack evidence records by status, headers, body digest, length, and timing. Use it to confirm a differential before reporting.",
    parameters: {
      baselineId: {
        type: "string",
        description: "Exact baseline probe or sentinel-evidence ID",
        required: true,
      },
      testId: {
        type: "string",
        description: "Exact test probe or sentinel-evidence ID",
        required: true,
      },
      requestId,
    },
  },
  {
    name: "sentinel_oast",
    description:
      "Start, inspect, or stop a bounded out-of-band HTTP/DNS callback listener for blind SSRF, XSS, or injection confirmation.",
    parameters: {
      action: action(
        ["start", "status", "list", "hits", "stop"],
        "Listener operation",
      ),
      listenerId: { type: "string", description: "Exact listener ID" },
      hostname: { type: "string", description: "Optional local bind hostname" },
      port: {
        type: "integer",
        description:
          "Optional HTTP listening port (0 selects an ephemeral port)",
      },
      dnsPort: {
        type: "integer",
        description: "Optional UDP DNS listening port (1–65535)",
      },
      dnsSuffix: {
        type: "string",
        description: "Optional DNS suffix for the token",
      },
      publicBaseUrl: {
        type: "string",
        description: "Optional callback base URL reachable from the target",
      },
      requestId,
    },
  },
  {
    name: "sentinel_tls_inspect",
    description:
      "Read one TLS endpoint's protocol, cipher, verification result, certificate names, and validity window.",
    parameters: {
      port: { type: "integer", description: "TLS port (default 443)" },
      timeoutMs,
      requestId,
    },
  },
  {
    name: "sentinel_dns_query",
    description:
      "Resolve bounded DNS records for the assigned host or names under it. PTR accepts an IPv4 address.",
    parameters: {
      names: {
        type: "array",
        description:
          "Optional names under the assigned host (default the host)",
        items: { type: "string" },
      },
      types: {
        type: "array",
        description: "Record types (default A, AAAA, CNAME, MX, TXT)",
        items: { type: "string" },
      },
      timeoutMs,
      requestId,
    },
  },
  {
    name: "sentinel_port_scan",
    description:
      "Scan the assigned host for open TCP ports using nmap when installed and a bounded connect scan otherwise.",
    parameters: {
      ports: {
        type: "string",
        description:
          "Port list such as 22,80,443 or 1-1024, or top (default top)",
      },
      service_detection: {
        type: "boolean",
        description: "Ask nmap for light service and version detection",
      },
      timeoutMs,
      requestId,
    },
  },
  {
    name: "sentinel_crawl",
    description:
      "Crawl one same-origin site within depth and page limits and record links, forms, and parameters.",
    parameters: {
      url: {
        type: "string",
        description: "Starting HTTP(S) URL on the assigned asset",
        required: true,
      },
      maxDepth: {
        type: "integer",
        description: "Maximum link depth from 0 to 3 (default 2)",
      },
      maxPages: {
        type: "integer",
        description: "Maximum pages from 1 to 100 (default 20)",
      },
      respectRobots: {
        type: "boolean",
        description: "Read and apply robots.txt Disallow rules (default true)",
      },
      timeoutMs,
      requestId,
    },
  },
  {
    name: "sentinel_content_discovery",
    description:
      "Probe a bounded path list on one origin and report distinct non-excluded responses.",
    parameters: {
      baseUrl: {
        type: "string",
        description: "Base HTTP(S) URL (default https://ASSIGNED_HOST/)",
      },
      paths: {
        type: "array",
        description: "Path or relative URL list (maximum 500)",
        items: { type: "string" },
        required: true,
      },
      method: {
        type: "string",
        description: "Request method (default GET)",
        enum: ["GET", "HEAD"],
      },
      excludeStatus: {
        type: "array",
        description: "Statuses to omit (default 404)",
        items: { type: "integer" },
      },
      concurrency: {
        type: "integer",
        description: "Workers from 1 to 8 (default 4)",
      },
      timeoutMs,
      requestId,
    },
  },
  {
    name: "sentinel_raw_probe",
    description:
      "Send bounded TCP or UDP bytes to the assigned host and record a bounded response.",
    parameters: {
      port: {
        type: "integer",
        description: "Destination port",
        required: true,
      },
      transport: {
        type: "string",
        description: "Transport (default tcp)",
        enum: ["tcp", "udp"],
      },
      send: {
        type: "string",
        description: "Bytes to send, interpreted as UTF-8 (default empty)",
      },
      readBytes: {
        type: "integer",
        description: "Maximum response bytes from 1 to 65536 (default 4096)",
      },
      timeoutMs,
      requestId,
    },
  },
  {
    name: "sentinel_command",
    description:
      "Run one allowlisted command with a bounded timeout and network access. The assigned host is exported as SENTINEL_TARGET. Requires operator approval for the state-changing tier.",
    parameters: {
      program: {
        type: "string",
        description:
          "Allowlisted program such as curl, openssl, nmap, sqlmap, or nuclei",
        required: true,
      },
      args: {
        type: "array",
        description: "Argument vector, maximum 64 strings",
        items: { type: "string" },
      },
      timeoutMs,
      destructive: {
        type: "boolean",
        description:
          "Require the destructive tier for a state-changing command",
      },
      requestId,
    },
  },
  {
    name: "sentinel_auth_test",
    description:
      "Try bounded credential pairs sequentially against one auth endpoint, with lockout-aware delays. Credentials may use {{secret:group:username}} and {{secret:group:password}}. Requires operator approval for the credential tier.",
    parameters: {
      url: {
        type: "string",
        description: "Exact login HTTP(S) URL on the assigned asset",
        required: true,
      },
      usernames: {
        type: "array",
        description: "Optional usernames to combine with passwords",
        items: { type: "string" },
      },
      passwords: {
        type: "array",
        description: "Optional passwords to combine with usernames",
        items: { type: "string" },
      },
      pairs: {
        type: "array",
        description: "Optional exact {username,password} pairs (maximum 20)",
        items: { type: "object" },
      },
      contentType: {
        type: "string",
        description: "Request body encoding (default form)",
        enum: ["form", "json"],
      },
      usernameField: {
        type: "string",
        description: "Username field name (default username)",
      },
      passwordField: {
        type: "string",
        description: "Password field name (default password)",
      },
      extraFields: {
        type: "object",
        description: "Optional additional form or JSON fields",
      },
      successStatus: {
        type: "array",
        description: "Statuses treated as success (default 200, 302, 303)",
        items: { type: "integer" },
      },
      successContains: {
        type: "string",
        description: "Optional response text required for success",
      },
      failureContains: {
        type: "string",
        description: "Optional response text that rejects success",
      },
      delayMs: {
        type: "integer",
        description: "Delay between attempts from 0 to 5000 (default 250)",
      },
      stopOnSuccess: {
        type: "boolean",
        description: "Stop after the first match (default true)",
      },
      timeoutMs,
      requestId,
    },
  },
  {
    name: "sentinel_technique_run",
    description:
      "Run one allowlisted ATT&CK technique command and report whether the matching defense coverage signal was already observed for this case.",
    parameters: {
      techniqueId: {
        type: "string",
        description: "ATT&CK technique ID such as T1110",
        required: true,
      },
      expectedSignal: {
        type: "string",
        description: "Optional exact defense coverage signal to look for",
      },
      program: {
        type: "string",
        description: "Allowlisted program to run",
        required: true,
      },
      args: {
        type: "array",
        description: "Argument vector, maximum 64 strings",
        items: { type: "string" },
      },
      timeoutMs,
      requestId,
    },
  },
  {
    name: "sentinel_cloud_check",
    description:
      "Check one bounded cloud metadata endpoint from the gateway host and record reachability.",
    parameters: {
      provider: {
        type: "string",
        description: "Cloud metadata provider",
        enum: ["aws", "gcp", "azure"],
        required: true,
      },
      timeoutMs,
      requestId,
    },
  },
  {
    name: "sentinel_identity_check",
    description:
      "Query LDAP root DSE, an LDAP simple bind, an SMB null session, or Kerberos KDC reachability. Credential actions require operator approval.",
    parameters: {
      action: action(
        ["ldap_rootdse", "ldap_bind", "smb_null_session", "kerberos_kdc"],
        "Identity check to run",
      ),
      port: {
        type: "integer",
        description: "Optional port (389/636/445/88 by default)",
      },
      tls: { type: "boolean", description: "Use LDAPS for LDAP actions" },
      username: { type: "string", description: "Optional bind username" },
      password: { type: "string", description: "Optional bind password" },
      timeoutMs,
      requestId,
    },
  },
  {
    name: "sentinel_plugin_list",
    description:
      "List enabled framework plugin tools, their classifications, declared endpoints, and parameter names. Read-only.",
    parameters: {},
  },
  {
    name: "sentinel_plugin_call",
    description:
      "Run one enabled framework plugin tool under this exact assignment. The adapter checks the plugin classification, declared endpoints, tier grant, budget, and records the result as attack evidence. Requires the state-changing tier.",
    parameters: {
      tool: {
        type: "string",
        description:
          "Exact namespaced plugin tool, such as plugin_masscan_scan",
        required: true,
      },
      args: {
        type: "object",
        description: "Plugin tool arguments",
      },
      timeoutMs,
      requestId,
    },
  },
  {
    name: "sentinel_email_posture",
    description:
      "Read SPF, DKIM, DMARC, SMTP banner, relay, or VRFY behavior for the assigned domain or host.",
    parameters: {
      action: action(
        ["dns", "smtp", "relay", "user_enum"],
        "Email posture check to run",
      ),
      domain: {
        type: "string",
        description: "Optional email domain (default the assigned host)",
      },
      dkimSelectors: {
        type: "array",
        description: "DKIM selectors to query",
        items: { type: "string" },
      },
      port: { type: "integer", description: "SMTP port (default 25)" },
      verifyUsers: {
        type: "array",
        description: "Optional users to VRFY",
        items: { type: "string" },
      },
      relayRecipient: {
        type: "string",
        description: "Exact external recipient for the relay check",
      },
      mailFrom: { type: "string", description: "Optional MAIL FROM address" },
      timeoutMs,
      requestId,
    },
  },
];

export function isSentinelAttackDefinition(name: string) {
  return sentinelAttackTools.some((tool) => tool.name === name);
}

function pluginEndpointAllows(
  endpoints: readonly string[],
  host: string,
) {
  if (!endpoints.length) return true;
  return endpoints.some((endpoint) => {
    try {
      const parsed = new URL(
        endpoint.includes("://") ? endpoint : `https://${endpoint}`,
      );
      return parsed.hostname === "*" ||
        allowedHost(host, parsed.hostname) ||
        allowedHost(parsed.hostname, host);
    } catch {
      return false;
    }
  });
}

const commandAllowlist = new Set([
  "curl",
  "openssl",
  "nmap",
  "dig",
  "host",
  "nslookup",
  "whois",
  "sqlmap",
  "nuclei",
  "ssh",
  "python",
  "python3",
  "nc",
  "ncat",
  "socat",
  "smbclient",
  "rpcclient",
  "ldapsearch",
  "kinit",
  "klist",
  "testssl.sh",
  "whatweb",
  "ffuf",
  "gobuster",
  "nikto",
  "wpscan",
  "enum4linux",
  "snmpwalk",
  "tcpdump",
]);

export interface SentinelAttackTarget {
  readonly caseId: string;
  readonly runId: string;
  readonly revision: number;
  readonly targetId: string;
  readonly host: string;
}

export interface SentinelAttackScope extends Scope {
  readonly operatorTarget?: SentinelAttackTarget;
  readonly pluginRegistry?: PluginRegistry;
}

interface AttackContext {
  readonly caseId: string;
  readonly runId: string;
  readonly revision: number;
  readonly targetId: string;
  readonly host: string;
  readonly evaluation: NonNullable<ReturnType<typeof readSentinelAssessment>>;
  readonly policy: ReturnType<typeof readSentinelAttackPolicy>;
}

function text(value: unknown, limit: number): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= limit &&
    value.isWellFormed() && !value.includes("\0");
}

function boundedStringArray(
  value: unknown,
  maximum: number,
  limit: number,
) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maximum) return;
  const strings = value.filter((item): item is string =>
    typeof item === "string" && !!item.trim() && item.length <= limit &&
    item.isWellFormed() && !item.includes("\0")
  );
  return strings.length === value.length ? strings : undefined;
}

function boundedInteger(
  value: unknown,
  minimum: number,
  maximum: number,
  fallback: number,
) {
  if (value === undefined) return fallback;
  return typeof value === "number" && Number.isSafeInteger(value) &&
      value >= minimum && value <= maximum
    ? value
    : undefined;
}

function allowedHost(expected: string, requested: string) {
  return requested === expected || requested.endsWith(`.${expected}`);
}

function targetUrl(host: string, path = "/", protocol = "https") {
  try {
    return new URL(`${protocol}://${host}${path}`);
  } catch {
    return;
  }
}

function attackContext(
  scope: SentinelAttackScope,
  name: SentinelAttackToolName,
  _args: Record<string, unknown>,
  tier?: SentinelAttackTier,
): AttackContext | string {
  const evaluation = readSentinelAssessment(scope.snapshotPath);
  const operator = scope.operatorTarget;
  let context: SentinelAttackTarget;
  if (operator) {
    if (
      !evaluation || evaluation.revision !== operator.revision ||
      evaluation.plan.runId !== operator.runId
    ) {
      return "Error: The selected attack revision is unavailable.";
    }
    context = operator;
  } else {
    if (
      scope.assessmentRevision === undefined || !scope.assignedTaskId ||
      !scope.assignedTaskLeaseToken
    ) {
      return "Error: An active leased Sentinel assignment is required.";
    }
    const review = assignedTarget(scope);
    const caseId = locateSentinelCase(scope.snapshotPath)?.caseId;
    const runId = evaluation?.plan.runId;
    if (!review?.nodeId || !caseId || !runId) {
      return "Error: The active assignment or assessment run is unavailable.";
    }
    const host = targetHost(scope, review.nodeId);
    if (!host) return "Error: The assigned asset host is unavailable.";
    context = {
      caseId,
      runId,
      revision: scope.assessmentRevision,
      targetId: review.nodeId,
      host,
    };
  }
  const policy = readSentinelAttackPolicy(
    scope.snapshotPath,
    context.caseId,
    context.runId,
  );
  const required = tier ?? sentinelAttackToolPolicies[name].tier;
  if (!attackTierGranted(policy, required)) {
    return `Error: The ${required} attack tier is not approved for this case run. Ask the operator to grant it with operator_runs.`;
  }
  return {
    ...context,
    evaluation: evaluation!,
    policy,
  };
}

function saveEvidence(
  scope: SentinelAttackScope,
  context: AttackContext,
  input: {
    readonly kind: SentinelAttackEvidenceKind;
    readonly title: string;
    readonly summary: string;
    readonly body: string;
    readonly requestId: string;
    readonly metadata?: Readonly<Record<string, string | number | boolean>>;
  },
) {
  return recordSentinelAttackEvidence(scope.snapshotPath, {
    caseId: context.caseId,
    runId: context.runId,
    evidenceRevision: context.revision,
    targetId: context.targetId,
    ...input,
  });
}

function project(
  evidence: SentinelAttackEvidence | undefined,
  result: Readonly<Record<string, unknown>>,
) {
  return JSON.stringify({
    _classification: "INTERNAL",
    ...(evidence && { evidence }),
    ...result,
  });
}

function spend(
  scope: SentinelAttackScope,
  context: AttackContext,
  name: SentinelAttackToolName,
  cost: number,
) {
  const budget = takeSentinelAttackBudget(scope.snapshotPath, {
    caseId: context.caseId,
    runId: context.runId,
    tool: name,
    cost,
  });
  return budget.ok
    ? undefined
    : `Error: The case attack budget is exhausted (${budget.remainingWindow} requests in this window, ${budget.remainingRun} in this run).`;
}

function sanitizeHeaders(value: unknown) {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const entries = Object.entries(value);
  if (entries.length > 32) return;
  const headers: Record<string, string> = {};
  for (const [name, item] of entries) {
    if (
      !/^[a-z0-9-]{1,64}$/i.test(name) ||
      ["host", "content-length", "connection", "transfer-encoding"].includes(
        name.toLowerCase(),
      ) || !text(item, 4096)
    ) return;
    headers[name] = item;
  }
  return headers;
}

function safeUrl(value: unknown, host: string) {
  if (!text(value, 4096)) return;
  try {
    const url = new URL(value);
    if (
      !["http:", "https:"].includes(url.protocol) || url.username ||
      url.password || !allowedHost(host, url.hostname)
    ) return;
    return url;
  } catch {
    return;
  }
}

function defaultBase(host: string) {
  return targetUrl(host, "/", "https");
}

function boundedBody(value: string, limit: number) {
  return value.length > limit ? `${value.slice(0, limit)}...` : value;
}

function exchangeJson(exchange: HttpExchange, bodyLimit: number) {
  const headers = Object.fromEntries(
    Object.entries(exchange.headers).map(([name, values]) => [
      name,
      /^(?:set-cookie|location|x-auth-token|x-api-key)$/i.test(name)
        ? ["[redacted]"]
        : values,
    ]),
  );
  return JSON.stringify(
    {
      url: exchange.url,
      method: exchange.method,
      status: exchange.status,
      statusText: exchange.statusText,
      headers,
      body: boundedBody(exchange.body, bodyLimit),
      bodySha256: exchange.bodySha256,
      bytes: exchange.bytes,
      durationMs: exchange.durationMs,
      redirects: exchange.redirects,
      requestHeaders: redactHttpHeaders(exchange.requestHeaders),
    },
    null,
    2,
  );
}

function probeObservation(
  scope: SentinelAttackScope,
  context: AttackContext,
  id: string,
) {
  if (id.startsWith("pentest-probe:")) {
    const probe = openSentinelPentestStore(scope.snapshotPath).readProbe(id);
    if (
      !probe || probe.caseId !== context.caseId || probe.runId !== context.runId
    ) {
      return;
    }
    return {
      source: "probe" as const,
      status: probe.status,
      body: probe.responseExcerpt,
      headers: { "content-type": [probe.contentType] },
      durationMs: 0,
      targetId: probe.targetId,
    };
  }
  if (id.startsWith("sentinel-evidence:")) {
    const record = readAttackEvidence(scope, context, id);
    if (!record) return;
    const body = readAttackEvidenceBody(scope, record);
    if (!body) return;
    try {
      const parsed = JSON.parse(body) as {
        status?: number;
        body?: string;
        headers?: Record<string, string[]>;
        durationMs?: number;
        targetId?: string;
      };
      if (
        typeof parsed.status !== "number" || typeof parsed.body !== "string"
      ) {
        return;
      }
      return {
        source: "evidence" as const,
        status: parsed.status,
        body: parsed.body,
        headers: parsed.headers ?? {},
        durationMs: parsed.durationMs,
        targetId: parsed.targetId,
      };
    } catch {
      return;
    }
  }
}

function readAttackEvidence(
  scope: SentinelAttackScope,
  context: AttackContext,
  id: string,
) {
  const record = readSentinelAttackEvidence(scope.snapshotPath, id);
  return record &&
      record.caseId === context.caseId && record.runId === context.runId
    ? record
    : undefined;
}

function readAttackEvidenceBody(
  scope: SentinelAttackScope,
  record: SentinelAttackEvidence,
) {
  return readSentinelAttackEvidenceBody(scope.snapshotPath, record);
}

function defenseSignal(
  evaluation: AttackContext["evaluation"],
  signal: string,
) {
  const observation = evaluation.result?.sharedGraph.observations.find(
    (item) => item.task === "defense_coverage",
  );
  const behaviors = observation?.facts.behaviors;
  if (!Array.isArray(behaviors)) return { observed: false, matches: [] };
  const matches: string[] = [];
  for (const behavior of behaviors) {
    if (!behavior || typeof behavior !== "object") continue;
    const signals = (behavior as { signals?: unknown }).signals;
    if (!Array.isArray(signals)) continue;
    for (const entry of signals) {
      if (
        entry && typeof entry === "object" &&
        (entry as { type?: unknown }).type === signal
      ) {
        const count = (entry as { alertCount?: unknown }).alertCount;
        if (typeof count === "number" && count > 0) {
          matches.push(String((behavior as { id?: unknown }).id ?? "behavior"));
        }
      }
    }
  }
  return { observed: matches.length > 0, matches };
}

function commandArgs(value: unknown) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 64) return;
  const args = value.filter((item): item is string =>
    typeof item === "string" && item.length <= 1024 &&
    item.isWellFormed() && !item.includes("\0")
  );
  return args.length === value.length ? args : undefined;
}

async function runCommand(
  scope: SentinelAttackScope,
  context: AttackContext,
  program: string,
  args: readonly string[],
  timeout: number,
  signal?: AbortSignal,
) {
  if (!commandAllowlist.has(program)) {
    return "Error: The program is not on the Sentinel command allowlist.";
  }
  return await runBoundedProgram(program, args, {
    timeoutMs: timeout,
    signal,
    cwd: dirname(scope.snapshotPath),
    env: {
      SENTINEL_TARGET: context.host,
      SENTINEL_CASE: context.caseId,
      SENTINEL_REVISION: String(context.revision),
    },
  });
}

async function runPluginExecutor(
  executor: (name: string, input: Record<string, unknown>) => Promise<
    string | null
  >,
  tool: string,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abortHandler: (() => void) | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("plugin timeout")),
        timeoutMs,
      );
    });
    const aborted = signal
      ? new Promise<never>((_, reject) => {
        abortHandler = () => reject(signal.reason ?? new Error("aborted"));
        if (signal.aborted) abortHandler();
        else signal.addEventListener("abort", abortHandler, { once: true });
      })
      : undefined;
    return await Promise.race([
      executor(tool, args),
      timeout,
      ...(aborted ? [aborted] : []),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (abortHandler) signal?.removeEventListener("abort", abortHandler);
  }
}

function commandBody(
  program: string,
  args: readonly string[],
  run: Awaited<ReturnType<typeof runBoundedProgram>>,
) {
  return JSON.stringify(
    {
      program,
      args,
      exitCode: run.exitCode,
      timedOut: run.timedOut,
      durationMs: run.durationMs,
      stdout: boundedBody(run.stdout, 48 * 1024),
      stderr: boundedBody(run.stderr, 8 * 1024),
    },
    null,
    2,
  );
}

const defaultDnsTypes: readonly SentinelDnsRecordType[] = [
  "A",
  "AAAA",
  "CNAME",
  "MX",
  "TXT",
];

export async function executeSentinelAttackTool(
  scope: SentinelAttackScope,
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (!isSentinelAttackTool(name)) return;
  const definition = sentinelAttackTools.find((tool) => tool.name === name);
  if (
    !definition ||
    Object.keys(args).some((key) => !Object.hasOwn(definition.parameters, key))
  ) return;
  try {
    if (name === "sentinel_http_request") {
      const selected = args.action ?? "request";
      if (
        !["create", "request", "list", "close"].includes(selected as string)
      ) {
        return;
      }
      if (selected === "list") {
        const context = attackContext(scope, name, args, "observe");
        if (typeof context === "string") return context;
        return project(undefined, {
          sessions: listSentinelHttpSessions(
            scope.snapshotPath,
            context.caseId,
            context.runId,
          ),
        });
      }
      if (selected === "close") {
        const context = attackContext(scope, name, args, "observe");
        if (typeof context === "string") return context;
        if (!text(args.sessionId, 256)) {
          return "Error: Supply the exact session ID to close.";
        }
        return project(undefined, {
          closed: closeSentinelHttpSession(
            scope.snapshotPath,
            args.sessionId,
          ),
        });
      }
      if (selected === "create") {
        const context = attackContext(scope, name, args, "active-safe");
        if (typeof context === "string") return context;
        if (!text(args.requestId, 128)) return "Error: Supply a request ID.";
        const budget = spend(scope, context, name, 1);
        if (budget) return budget;
        const session = createSentinelHttpSession(scope.snapshotPath, {
          caseId: context.caseId,
          runId: context.runId,
          evidenceRevision: context.revision,
          targetId: context.targetId,
          requestId: args.requestId.toLowerCase(),
        });
        return session
          ? project(undefined, { session })
          : "Error: The HTTP session store is full.";
      }

      const method = String(args.method ?? "GET").toUpperCase();
      if (
        !["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].includes(
          method,
        )
      ) {
        return;
      }
      const requiredTier: SentinelAttackTier =
        ["GET", "HEAD", "OPTIONS"].includes(method)
          ? "active-safe"
          : "state-changing";
      const context = attackContext(scope, name, args, requiredTier);
      if (typeof context === "string") return context;
      const url = safeUrl(args.url, context.host);
      if (!url) return "Error: Supply an HTTP(S) URL on the assigned asset.";
      const headers = sanitizeHeaders(args.headers);
      if (headers === undefined) {
        return "Error: The request headers are invalid.";
      }
      const body = args.body === undefined
        ? undefined
        : typeof args.body === "string" && args.body.length <= 64 * 1024
        ? args.body
        : undefined;
      if (args.body !== undefined && body === undefined) {
        return "Error: The request body is invalid.";
      }
      if (!text(args.requestId, 128)) return "Error: Supply a request ID.";
      const sessionId = text(args.sessionId, 256) ? args.sessionId : undefined;
      const session = sessionId
        ? readSentinelHttpSession(
          scope.snapshotPath,
          sessionId,
          context.caseId,
          context.runId,
        )
        : undefined;
      if (sessionId && !session) {
        return "Error: The HTTP session is unavailable for this run.";
      }
      const follow = args.followRedirects === true;
      const maxRedirects = boundedInteger(args.maxRedirects, 0, 8, 5);
      const timeout = boundedInteger(args.timeoutMs, 100, 60_000, 15_000);
      if (maxRedirects === undefined || timeout === undefined) return;
      const budget = spend(scope, context, name, 1);
      if (budget) return budget;
      const allowUrl = (candidate: URL) =>
        allowedHost(context.host, candidate.hostname);
      const jar = createSentinelCookieJar(session?.cookies ?? []);
      const exchange = await withSentinelAttackConcurrency(
        `${context.caseId}\n${context.runId}`,
        signal,
        () =>
          performHttpExchange({
            url,
            method,
            headers,
            ...(body !== undefined && { body }),
            jar,
            followRedirects: follow,
            maxRedirects: follow ? maxRedirects : 0,
            timeoutMs: timeout,
            signal,
            allowUrl,
          }),
      );
      if (!exchange) return "Error: The HTTP exchange failed or left scope.";
      if (session) {
        updateSentinelHttpSession(
          scope.snapshotPath,
          session.id,
          (current) => ({
            ...current,
            cookies: jar.cookies(),
            requestCount: current.requestCount + 1,
          }),
        );
      }
      const evidence = saveEvidence(scope, context, {
        kind: "http_exchange",
        title: `${method} ${url.pathname}`,
        summary:
          `${method} ${exchange.url} returned ${exchange.status} in ${exchange.durationMs}ms.`,
        body: exchangeJson(exchange, 64 * 1024),
        requestId: args.requestId.toLowerCase(),
        metadata: {
          method,
          status: exchange.status,
          host: url.hostname,
          ...(follow && { redirects: exchange.redirects.length }),
        },
      });
      return project(evidence, {
        ...(session && { sessionId: session.id }),
        exchange: {
          url: exchange.url,
          method: exchange.method,
          status: exchange.status,
          headers: exchange.headers,
          body: boundedBody(exchange.body, 8 * 1024),
          bytes: exchange.bytes,
          durationMs: exchange.durationMs,
          redirects: exchange.redirects,
        },
      });
    }

    if (name === "sentinel_probe_compare") {
      const context = attackContext(scope, name, args, "observe");
      if (typeof context === "string") return context;
      if (
        !text(args.baselineId, 128) || !text(args.testId, 128) ||
        !text(args.requestId, 128)
      ) return;
      const exactRequestId = args.requestId.toLowerCase();
      const baseline = probeObservation(scope, context, args.baselineId);
      const test = probeObservation(scope, context, args.testId);
      if (!baseline || !test) {
        return "Error: Both exact probe or evidence IDs are required.";
      }
      const comparison = compareHttpObservations(baseline, test);
      const evidence = saveEvidence(scope, context, {
        kind: "comparison",
        title: "HTTP differential",
        summary: `${comparison.verdict}: status ${
          comparison.statusChanged ? "changed" : "unchanged"
        }, length ${
          comparison.lengthDelta >= 0 ? "+" : ""
        }${comparison.lengthDelta}.`,
        body: JSON.stringify(
          {
            baseline: { source: baseline.source, status: baseline.status },
            test: { source: test.source, status: test.status },
            comparison,
          },
          null,
          2,
        ),
        requestId: exactRequestId,
        metadata: {
          verdict: comparison.verdict,
          status_changed: comparison.statusChanged,
        },
      });
      return project(evidence, {
        comparison,
        baseline: {
          source: baseline.source,
          status: baseline.status,
          bytes: baseline.body.length,
        },
        test: {
          source: test.source,
          status: test.status,
          bytes: test.body.length,
        },
      });
    }

    if (name === "sentinel_oast") {
      const selected = args.action ?? "status";
      if (
        !["start", "status", "list", "hits", "stop"].includes(
          selected as string,
        )
      ) {
        return;
      }
      const context = attackContext(
        scope,
        name,
        args,
        selected === "start" ? "state-changing" : "observe",
      );
      if (typeof context === "string") return context;
      if (selected === "start") {
        if (!text(args.requestId, 128)) return "Error: Supply a request ID.";
        if (
          args.port !== undefined &&
          boundedInteger(args.port, 0, 65_535, 0) === undefined
        ) return;
        if (
          args.dnsPort !== undefined &&
          boundedInteger(args.dnsPort, 1, 65_535, 53) === undefined
        ) return;
        const budget = spend(scope, context, name, 1);
        if (budget) return budget;
        const listener = startSentinelOast(scope.snapshotPath, {
          caseId: context.caseId,
          runId: context.runId,
          evidenceRevision: context.revision,
          targetId: context.targetId,
          ...(text(args.hostname, 253) && { hostname: args.hostname }),
          ...(typeof args.port === "number" && { port: args.port }),
          ...(typeof args.dnsPort === "number" && { dnsPort: args.dnsPort }),
          ...(text(args.dnsSuffix, 253) && { dnsSuffix: args.dnsSuffix }),
          ...(text(args.publicBaseUrl, 4096) && {
            publicBaseUrl: args.publicBaseUrl,
          }),
          requestId: args.requestId.toLowerCase(),
        });
        if (!listener) return "Error: The callback listener could not start.";
        const evidence = saveEvidence(scope, context, {
          kind: "oast",
          title: "OAST listener",
          summary: `Started ${
            listener.httpUrl ?? listener.dnsName ?? listener.id
          }.`,
          body: JSON.stringify(listener, null, 2),
          requestId: `${args.requestId.toLowerCase()}:listener`,
          metadata: { listener: listener.id },
        });
        return project(evidence, { listener });
      }
      if (selected === "list") {
        return project(undefined, {
          listeners: listSentinelOast(
            scope.snapshotPath,
            context.caseId,
            context.runId,
          ).map(({ hits, ...listener }) => ({
            ...listener,
            hitCount: hits.length,
          })),
        });
      }
      if (!text(args.listenerId, 128)) {
        return "Error: Supply the exact listener ID.";
      }
      const listener = readSentinelOast(scope.snapshotPath, args.listenerId);
      if (!listener) return "Error: The callback listener is unavailable.";
      if (selected === "stop") {
        return project(undefined, {
          stopped: await stopSentinelOast(scope.snapshotPath, listener.id),
        });
      }
      if (selected === "hits") {
        return project(undefined, { hits: listener.hits.slice(-100) });
      }
      return project(undefined, { listener });
    }

    if (name === "sentinel_tls_inspect") {
      const context = attackContext(scope, name, args, "observe");
      if (typeof context === "string") return context;
      const port = boundedInteger(args.port, 1, 65_535, 443);
      const timeout = boundedInteger(args.timeoutMs, 100, 60_000, 10_000);
      if (port === undefined || timeout === undefined) return;
      if (!text(args.requestId, 128)) return;
      const budget = spend(scope, context, name, 1);
      if (budget) return budget;
      const inspection = await withSentinelAttackConcurrency(
        `${context.caseId}\n${context.runId}`,
        signal,
        () => inspectTlsEndpoint(context.host, port, timeout, signal),
      );
      if (!inspection) return "Error: The TLS endpoint could not be inspected.";
      const evidence = saveEvidence(scope, context, {
        kind: "tls",
        title: `TLS ${context.host}:${port}`,
        summary: `${inspection.protocol ?? "TLS"} ${
          inspection.subject ?? inspection.fingerprintSha256 ??
            "certificate read"
        }`.slice(0, 4096),
        body: JSON.stringify(inspection, null, 2),
        requestId: args.requestId.toLowerCase(),
        metadata: { port, method: inspection.method },
      });
      return project(evidence, { inspection });
    }

    if (name === "sentinel_dns_query") {
      const context = attackContext(scope, name, args, "active-safe");
      if (typeof context === "string") return context;
      const names = args.names === undefined
        ? [context.host]
        : boundedStringArray(args.names, 50, 253);
      if (!names) return "Error: The DNS name list is invalid.";
      const types = args.types === undefined
        ? defaultDnsTypes
        : boundedStringArray(args.types, sentinelDnsRecordTypes.length, 8);
      if (
        !types ||
        types.some((type) =>
          !sentinelDnsRecordTypes.includes(type as SentinelDnsRecordType)
        )
      ) return "Error: The DNS record type list is invalid.";
      for (const name of names) {
        if (!/^[a-f0-9:.]+$/i.test(name) && !allowedHost(context.host, name)) {
          return "Error: Every DNS name must be the assigned host or under it.";
        }
      }
      const timeout = boundedInteger(args.timeoutMs, 100, 60_000, 5_000);
      if (timeout === undefined || !text(args.requestId, 128)) return;
      const budget = spend(scope, context, name, names.length);
      if (budget) return budget;
      const records = await withSentinelAttackConcurrency(
        `${context.caseId}\n${context.runId}`,
        signal,
        () =>
          queryDnsRecords(
            names,
            types as SentinelDnsRecordType[],
            timeout,
            signal,
          ),
      );
      const evidence = saveEvidence(scope, context, {
        kind: "dns",
        title: `DNS ${names.join(", ")}`.slice(0, 256),
        summary:
          `Resolved ${records.length} record sets for ${names.length} name(s).`,
        body: JSON.stringify(records, null, 2),
        requestId: args.requestId.toLowerCase(),
        metadata: { names: names.length, record_sets: records.length },
      });
      return project(evidence, { records });
    }

    if (name === "sentinel_port_scan") {
      const context = attackContext(scope, name, args, "active-safe");
      if (typeof context === "string") return context;
      const ports = args.ports === undefined ? "top" : args.ports;
      if (!text(ports, 3072)) return "Error: Supply a bounded port list.";
      const timeout = boundedInteger(args.timeoutMs, 100, 60_000, 10_000);
      if (timeout === undefined || !text(args.requestId, 128)) return;
      const budget = spend(scope, context, name, 1);
      if (budget) return budget;
      const scan = await withSentinelAttackConcurrency(
        `${context.caseId}\n${context.runId}`,
        signal,
        () =>
          scanNetworkTarget({
            target: context.host,
            ports,
            ...(args.service_detection === true && { service_detection: true }),
            timeout_ms: timeout,
          }),
      );
      if (!scan || scan.startsWith("Error:")) {
        return scan ?? "Error: The port scan failed.";
      }
      const evidence = saveEvidence(scope, context, {
        kind: "port_scan",
        title: `Port scan ${context.host}`,
        summary: `Scanned ${ports === "top" ? "common ports" : ports}.`,
        body: scan,
        requestId: args.requestId.toLowerCase(),
        metadata: { target: context.host },
      });
      return project(evidence, { scan: JSON.parse(scan) });
    }

    if (name === "sentinel_crawl") {
      const context = attackContext(scope, name, args, "active-safe");
      if (typeof context === "string") return context;
      const start = safeUrl(args.url, context.host);
      if (!start) return "Error: Supply a start URL on the assigned asset.";
      const depth = boundedInteger(args.maxDepth, 0, 3, 2);
      const pages = boundedInteger(args.maxPages, 1, 100, 20);
      const timeout = boundedInteger(args.timeoutMs, 100, 60_000, 10_000);
      if (
        depth === undefined || pages === undefined || timeout === undefined ||
        !text(args.requestId, 128)
      ) return;
      const budget = spend(scope, context, name, pages);
      if (budget) return budget;
      const crawl = await withSentinelAttackConcurrency(
        `${context.caseId}\n${context.runId}`,
        signal,
        () =>
          crawlSite({
            start,
            maxDepth: depth,
            maxPages: pages,
            timeoutMs: timeout,
            respectRobots: args.respectRobots !== false,
            signal,
            allowUrl: (candidate) =>
              candidate.protocol === start.protocol &&
              candidate.host === start.host,
            hit: () => signal?.aborted === true,
          }),
      );
      if (!crawl) return "Error: The crawl could not start.";
      const evidence = saveEvidence(scope, context, {
        kind: "crawl",
        title: `Crawl ${start.href}`.slice(0, 256),
        summary:
          `Read ${crawl.pages.length} page(s) and found ${crawl.endpoints.length} endpoint(s).`,
        body: JSON.stringify(crawl, null, 2),
        requestId: args.requestId.toLowerCase(),
        metadata: {
          pages: crawl.pages.length,
          endpoints: crawl.endpoints.length,
        },
      });
      return project(evidence, { crawl });
    }

    if (name === "sentinel_content_discovery") {
      const context = attackContext(scope, name, args, "active-safe");
      if (typeof context === "string") return context;
      const base = args.baseUrl === undefined
        ? defaultBase(context.host)
        : safeUrl(args.baseUrl, context.host);
      if (!base) return "Error: Supply a base URL on the assigned asset.";
      const paths = boundedStringArray(args.paths, 500, 2048);
      if (!paths?.length) return "Error: Supply a path list up to 500 items.";
      const exclude = args.excludeStatus === undefined
        ? [404]
        : Array.isArray(args.excludeStatus)
        ? args.excludeStatus.filter((value): value is number =>
          typeof value === "number" && Number.isSafeInteger(value)
        )
        : undefined;
      if (!exclude) return;
      const concurrency = boundedInteger(args.concurrency, 1, 8, 4);
      const timeout = boundedInteger(args.timeoutMs, 100, 60_000, 8_000);
      if (concurrency === undefined || timeout === undefined) return;
      if (!text(args.requestId, 128)) return;
      const budget = spend(scope, context, name, paths.length);
      if (budget) return budget;
      const discovery = await withSentinelAttackConcurrency(
        `${context.caseId}\n${context.runId}`,
        signal,
        () =>
          discoverContent({
            base,
            paths,
            method: args.method === "HEAD" ? "HEAD" : "GET",
            excludeStatus: exclude,
            concurrency,
            timeoutMs: timeout,
            signal,
            allowUrl: (candidate) =>
              allowedHost(context.host, candidate.hostname),
            hit: () => signal?.aborted === true,
          }),
      );
      if (!discovery) return "Error: The content discovery run failed.";
      const evidence = saveEvidence(scope, context, {
        kind: "content_discovery",
        title: `Content discovery ${base.href}`.slice(0, 256),
        summary:
          `${discovery.attempts} attempt(s), ${discovery.found.length} distinct response(s).`,
        body: JSON.stringify(discovery, null, 2),
        requestId: args.requestId.toLowerCase(),
        metadata: {
          attempts: discovery.attempts,
          found: discovery.found.length,
        },
      });
      return project(evidence, { discovery });
    }

    if (name === "sentinel_raw_probe") {
      const context = attackContext(scope, name, args, "active-safe");
      if (typeof context === "string") return context;
      const port = boundedInteger(args.port, 1, 65_535, 0);
      const readBytes = boundedInteger(args.readBytes, 1, 65_536, 4096);
      const timeout = boundedInteger(args.timeoutMs, 100, 60_000, 5_000);
      if (
        port === undefined || readBytes === undefined || timeout === undefined
      ) {
        return "Error: Supply a port, read size, and timeout.";
      }
      const send = args.send === undefined
        ? ""
        : typeof args.send === "string" && args.send.length <= 8192
        ? args.send
        : undefined;
      if (send === undefined || !text(args.requestId, 128)) return;
      const budget = spend(scope, context, name, 1);
      if (budget) return budget;
      const probe = await withSentinelAttackConcurrency(
        `${context.caseId}\n${context.runId}`,
        signal,
        () =>
          probeRawEndpoint({
            host: context.host,
            port,
            transport: args.transport === "udp" ? "udp" : "tcp",
            send,
            readBytes,
            timeoutMs: timeout,
            signal,
          }),
      );
      if (!probe) return "Error: The raw probe could not connect.";
      const evidence = saveEvidence(scope, context, {
        kind: "raw_probe",
        title: `${probe.transport.toUpperCase()} ${context.host}:${port}`,
        summary:
          `Sent ${probe.sentBytes} byte(s), read ${probe.receivedBytes} byte(s).`,
        body: JSON.stringify(probe, null, 2),
        requestId: args.requestId.toLowerCase(),
        metadata: { port, transport: probe.transport },
      });
      return project(evidence, { probe });
    }

    if (name === "sentinel_command") {
      const context = attackContext(
        scope,
        name,
        args,
        args.destructive === true ? "destructive" : "state-changing",
      );
      if (typeof context === "string") return context;
      if (!text(args.program, 64)) return;
      const program = args.program;
      const commandArgsValue = commandArgs(args.args);
      if (!commandArgsValue) return "Error: The argument vector is invalid.";
      const timeout = boundedInteger(args.timeoutMs, 100, 120_000, 30_000);
      if (timeout === undefined || !text(args.requestId, 128)) return;
      const budget = spend(scope, context, name, 1);
      if (budget) return budget;
      const run = await withSentinelAttackConcurrency(
        `${context.caseId}\n${context.runId}`,
        signal,
        () =>
          runCommand(
            scope,
            context,
            program,
            commandArgsValue,
            timeout,
            signal,
          ),
      );
      if (typeof run === "string") return run;
      const evidence = saveEvidence(scope, context, {
        kind: "command",
        title: program,
        summary: `Exit ${run.exitCode}, ${run.durationMs}ms, ${
          run.timedOut ? "timed out" : "completed"
        }.`,
        body: commandBody(program, commandArgsValue, run),
        requestId: args.requestId.toLowerCase(),
        metadata: {
          program,
          exit_code: run.exitCode,
          timed_out: run.timedOut,
          duration_ms: run.durationMs,
        },
      });
      return project(evidence, {
        exitCode: run.exitCode,
        timedOut: run.timedOut,
        durationMs: run.durationMs,
        stdout: boundedBody(run.stdout, 8 * 1024),
        stderr: boundedBody(run.stderr, 4 * 1024),
      });
    }

    if (name === "sentinel_auth_test") {
      const context = attackContext(scope, name, args, "credential");
      if (typeof context === "string") return context;
      const url = safeUrl(args.url, context.host);
      if (!url) return "Error: Supply an auth URL on the assigned asset.";
      const usernames = boundedStringArray(args.usernames, 20, 256) ?? [];
      const passwords = boundedStringArray(args.passwords, 20, 256) ?? [];
      const exact = Array.isArray(args.pairs)
        ? args.pairs.flatMap((item) => {
          if (!item || typeof item !== "object") return [];
          const { username, password } = item as Record<string, unknown>;
          return typeof username === "string" && typeof password === "string" &&
              username.length <= 256 && password.length <= 256
            ? [{ username, password }]
            : [];
        })
        : [];
      const pairs = exact.length
        ? exact.slice(0, 20)
        : usernames.flatMap((username) =>
          passwords.map((password) => ({ username, password }))
        ).slice(0, 20);
      if (!pairs.length) return "Error: Supply bounded credentials to test.";
      const successStatus = args.successStatus === undefined
        ? [200, 302, 303]
        : Array.isArray(args.successStatus)
        ? args.successStatus.filter((value): value is number =>
          typeof value === "number" && Number.isSafeInteger(value)
        )
        : undefined;
      if (!successStatus) return;
      const delay = boundedInteger(args.delayMs, 0, 5_000, 250);
      const timeout = boundedInteger(args.timeoutMs, 100, 60_000, 10_000);
      if (delay === undefined || timeout === undefined) return;
      if (!text(args.requestId, 128)) return;
      const budget = spend(scope, context, name, pairs.length);
      if (budget) return budget;
      const extraFields = args.extraFields &&
          typeof args.extraFields === "object" &&
          !Array.isArray(args.extraFields)
        ? Object.fromEntries(
          Object.entries(args.extraFields).filter(([, value]) =>
            typeof value === "string"
          ).map(([key, value]) => [key, value as string]),
        )
        : undefined;
      const result = await withSentinelAttackConcurrency(
        `${context.caseId}\n${context.runId}`,
        signal,
        () =>
          testCredentials({
            url,
            method: "POST",
            contentType: args.contentType === "json" ? "json" : "form",
            usernameField: text(args.usernameField, 64)
              ? args.usernameField
              : "username",
            passwordField: text(args.passwordField, 64)
              ? args.passwordField
              : "password",
            ...(extraFields && { extraFields }),
            pairs,
            successStatus,
            ...(text(args.successContains, 1024) && {
              successContains: args.successContains,
            }),
            ...(text(args.failureContains, 1024) && {
              failureContains: args.failureContains,
            }),
            delayMs: delay,
            timeoutMs: timeout,
            stopOnSuccess: args.stopOnSuccess !== false,
            signal,
            allowUrl: (candidate) =>
              allowedHost(context.host, candidate.hostname),
          }),
      );
      if (!result) return "Error: The credential test failed.";
      const evidence = saveEvidence(scope, context, {
        kind: "auth_test",
        title: `Auth test ${url.pathname}`.slice(0, 256),
        summary: `${result.attempts.length} attempt(s); match ${
          result.success === undefined ? "none" : `at ${result.success}`
        }.`,
        body: JSON.stringify(
          {
            url: url.href,
            attempts: result.attempts,
            success: result.success,
          },
          null,
          2,
        ),
        requestId: args.requestId.toLowerCase(),
        metadata: {
          attempts: result.attempts.length,
          success: result.success !== undefined,
        },
      });
      return project(evidence, {
        attempts: result.attempts,
        success: result.success,
      });
    }

    if (name === "sentinel_technique_run") {
      const context = attackContext(scope, name, args, "state-changing");
      if (typeof context === "string") return context;
      if (!text(args.techniqueId, 32) || !text(args.program, 64)) return;
      const techniqueId = args.techniqueId;
      const program = args.program;
      const commandArgsValue = commandArgs(args.args);
      if (!commandArgsValue) return "Error: The argument vector is invalid.";
      const timeout = boundedInteger(args.timeoutMs, 100, 120_000, 30_000);
      if (timeout === undefined || !text(args.requestId, 128)) return;
      const budget = spend(scope, context, name, 1);
      if (budget) return budget;
      const run = await withSentinelAttackConcurrency(
        `${context.caseId}\n${context.runId}`,
        signal,
        () =>
          runCommand(
            scope,
            context,
            program,
            commandArgsValue,
            timeout,
            signal,
          ),
      );
      if (typeof run === "string") return run;
      const signalName = text(args.expectedSignal, 128)
        ? args.expectedSignal
        : undefined;
      const defense = signalName
        ? defenseSignal(context.evaluation, signalName)
        : { observed: false, matches: [] };
      const evidence = saveEvidence(scope, context, {
        kind: "technique",
        title: `${techniqueId} ${program}`,
        summary: `Exit ${run.exitCode}; ${
          signalName
            ? `${signalName} ${defense.observed ? "observed" : "not observed"}`
            : "no expected signal supplied"
        }.`,
        body: JSON.stringify(
          {
            techniqueId,
            expectedSignal: signalName,
            command: commandBody(program, commandArgsValue, run),
            defense,
          },
          null,
          2,
        ),
        requestId: args.requestId.toLowerCase(),
        metadata: {
          technique: techniqueId,
          exit_code: run.exitCode,
          signal_observed: defense.observed,
        },
      });
      return project(evidence, {
        techniqueId: args.techniqueId,
        expectedSignal: signalName,
        defense,
        exitCode: run.exitCode,
        timedOut: run.timedOut,
        stdout: boundedBody(run.stdout, 8 * 1024),
        stderr: boundedBody(run.stderr, 4 * 1024),
      });
    }

    if (name === "sentinel_cloud_check") {
      const context = attackContext(scope, name, args, "active-safe");
      if (typeof context === "string") return context;
      if (!["aws", "gcp", "azure"].includes(args.provider as string)) return;
      const timeout = boundedInteger(args.timeoutMs, 100, 60_000, 3_000);
      if (timeout === undefined || !text(args.requestId, 128)) return;
      const budget = spend(scope, context, name, 1);
      if (budget) return budget;
      const check = await withSentinelAttackConcurrency(
        `${context.caseId}\n${context.runId}`,
        signal,
        () =>
          checkCloudMetadata(
            args.provider as SentinelCloudProvider,
            timeout,
            signal,
          ),
      );
      const evidence = saveEvidence(scope, context, {
        kind: "cloud",
        title: `Cloud metadata ${args.provider}`,
        summary: check.reachable
          ? `${args.provider} metadata returned ${check.status}.`
          : `${args.provider} metadata was unreachable.`,
        body: JSON.stringify(check, null, 2),
        requestId: args.requestId.toLowerCase(),
        metadata: {
          provider: args.provider as string,
          reachable: check.reachable,
        },
      });
      return project(evidence, { check });
    }

    if (name === "sentinel_identity_check") {
      const selected = args.action ?? "ldap_rootdse";
      if (
        !["ldap_rootdse", "ldap_bind", "smb_null_session", "kerberos_kdc"]
          .includes(selected as string)
      ) return;
      const credential = selected === "ldap_bind" ||
        selected === "smb_null_session";
      const context = attackContext(
        scope,
        name,
        args,
        credential ? "credential" : "active-safe",
      );
      if (typeof context === "string") return context;
      const timeout = boundedInteger(args.timeoutMs, 100, 60_000, 10_000);
      if (timeout === undefined || !text(args.requestId, 128)) return;
      const budget = spend(scope, context, name, 1);
      if (budget) return budget;
      let result: unknown;
      if (selected === "ldap_rootdse" || selected === "ldap_bind") {
        if (
          selected === "ldap_bind" &&
          (!text(args.username, 256) || !text(args.password, 1024))
        ) {
          return "Error: Supply the exact bind username and password.";
        }
        const port = boundedInteger(
          args.port,
          1,
          65_535,
          args.tls === true ? 636 : 389,
        );
        if (port === undefined) return;
        result = await withSentinelAttackConcurrency(
          `${context.caseId}\n${context.runId}`,
          signal,
          () =>
            ldapRootDse({
              host: context.host,
              port,
              tls: args.tls === true,
              ...(text(args.username, 256) && { username: args.username }),
              ...(text(args.password, 1024) && { password: args.password }),
              timeoutMs: timeout,
              signal,
            }),
        );
      } else if (selected === "smb_null_session") {
        const port = boundedInteger(args.port, 1, 65_535, 445);
        if (port === undefined) return;
        result = await withSentinelAttackConcurrency(
          `${context.caseId}\n${context.runId}`,
          signal,
          () =>
            smbSessionCheck({
              host: context.host,
              port,
              timeoutMs: timeout,
              signal,
              run: (program, commandArgs) =>
                runBoundedProgram(program, commandArgs, {
                  timeoutMs: timeout,
                  signal,
                }),
            }),
        );
      } else {
        const port = boundedInteger(args.port, 1, 65_535, 88);
        if (port === undefined) return;
        result = await withSentinelAttackConcurrency(
          `${context.caseId}\n${context.runId}`,
          signal,
          () =>
            kerberosKdcCheck({
              host: context.host,
              port,
              timeoutMs: timeout,
              signal,
            }),
        );
      }
      if (result === undefined) return "Error: The identity check failed.";
      const evidence = saveEvidence(scope, context, {
        kind: "identity",
        title: `Identity ${selected}`,
        summary: `${selected} against ${context.host}.`,
        body: JSON.stringify(result, null, 2),
        requestId: args.requestId.toLowerCase(),
        metadata: { check: selected as string },
      });
      return project(evidence, { check: selected, result });
    }

    if (name === "sentinel_plugin_list") {
      const context = attackContext(scope, name, args, "observe");
      if (typeof context === "string") return context;
      const registry = scope.pluginRegistry;
      if (!registry) {
        return "Error: The framework plugin registry is unavailable.";
      }
      const plugins = registry.getAllPlugins().slice(0, 32).map((plugin) => ({
        name: plugin.loaded.exports.manifest.name,
        version: plugin.loaded.exports.manifest.version,
        classification: plugin.classification ?? "INTERNAL",
        declaredEndpoints: plugin.loaded.exports.manifest.declaredEndpoints,
        tools: plugin.namespacedTools.slice(0, 64).map((definition) => ({
          name: definition.name,
          description: definition.description.slice(0, 256),
          parameters: Object.keys(definition.parameters),
        })),
      }));
      return project(undefined, { plugins });
    }

    if (name === "sentinel_plugin_call") {
      const context = attackContext(scope, name, args, "state-changing");
      if (typeof context === "string") return context;
      const registry = scope.pluginRegistry;
      if (!registry) {
        return "Error: The framework plugin registry is unavailable.";
      }
      if (!text(args.tool, 256) || !text(args.requestId, 128)) {
        return "Error: Supply the exact plugin tool and a request ID.";
      }
      const tool = args.tool;
      const decoded = decodePluginToolName(tool, registry.getPluginNames());
      const plugin = decoded && registry.getPlugin(decoded.pluginName);
      if (
        !decoded || !plugin ||
        !plugin.namespacedTools.some((definition) => definition.name === tool)
      ) {
        return "Error: The exact plugin tool is not enabled.";
      }
      const classification = plugin.classification ?? "INTERNAL";
      if (!canFlowTo(classification, "INTERNAL")) {
        return "Error: The plugin classification cannot flow to this Sentinel session.";
      }
      const endpoints = plugin.loaded.exports.manifest.declaredEndpoints;
      if (!pluginEndpointAllows(endpoints, context.host)) {
        return "Error: The plugin's declared endpoints do not include the assigned asset.";
      }
      const pluginArgs = args.args === undefined
        ? {}
        : args.args && typeof args.args === "object" &&
            !Array.isArray(args.args)
        ? args.args as Record<string, unknown>
        : undefined;
      if (!pluginArgs) return "Error: The plugin arguments are invalid.";
      const timeout = boundedInteger(args.timeoutMs, 100, 120_000, 30_000);
      if (timeout === undefined) return;
      const budget = spend(scope, context, name, 1);
      if (budget) return budget;
      let result: string | null;
      try {
        result = await withSentinelAttackConcurrency(
          `${context.caseId}\n${context.runId}`,
          signal,
          () =>
            runPluginExecutor(
              plugin.executor,
              decoded.toolName,
              pluginArgs,
              timeout,
              signal,
            ),
        );
      } catch {
        return "Error: The plugin call failed or timed out.";
      }
      if (result === null) {
        return "Error: The plugin did not handle the tool call.";
      }
      const safeResult = boundedBody(
        redactCredentialText(result),
        64 * 1024,
      );
      const evidence = saveEvidence(scope, context, {
        kind: "plugin",
        title: tool,
        summary: `Plugin ${decoded.pluginName} ran ${decoded.toolName}.`,
        body: JSON.stringify(
          {
            tool,
            plugin: decoded.pluginName,
            pluginTool: decoded.toolName,
            classification,
            declaredEndpoints: endpoints,
            args: pluginArgs,
            result: safeResult,
          },
          null,
          2,
        ),
        requestId: args.requestId.toLowerCase(),
        metadata: {
          plugin: decoded.pluginName,
          tool: decoded.toolName,
          classification,
        },
      });
      return project(evidence, {
        plugin: decoded.pluginName,
        tool: decoded.toolName,
        result: boundedBody(safeResult, 8 * 1024),
      });
    }

    if (name === "sentinel_email_posture") {
      const selected = args.action ?? "dns";
      if (!["dns", "smtp", "relay", "user_enum"].includes(selected as string)) {
        return;
      }
      const context = attackContext(
        scope,
        name,
        args,
        selected === "relay" ? "state-changing" : "active-safe",
      );
      if (typeof context === "string") return context;
      const domain = text(args.domain, 253) ? args.domain : context.host;
      const timeout = boundedInteger(args.timeoutMs, 100, 60_000, 10_000);
      if (timeout === undefined || !text(args.requestId, 128)) return;
      if (selected === "relay" && !text(args.relayRecipient, 320)) {
        return "Error: Supply an exact external relay recipient.";
      }
      const relayRecipient = selected === "relay" &&
          text(args.relayRecipient, 320)
        ? args.relayRecipient
        : undefined;
      const mailFrom = text(args.mailFrom, 320) ? args.mailFrom : undefined;
      const budget = spend(scope, context, name, 1);
      if (budget) return budget;
      let result: unknown;
      if (selected === "dns") {
        const selectors = args.dkimSelectors === undefined
          ? ["default", "google", "selector1", "selector2", "k1", "mail"]
          : boundedStringArray(args.dkimSelectors, 12, 64);
        if (!selectors) return "Error: The DKIM selector list is invalid.";
        result = await withSentinelAttackConcurrency(
          `${context.caseId}\n${context.runId}`,
          signal,
          () =>
            emailDnsPosture({
              domain,
              dkimSelectors: selectors,
              timeoutMs: timeout,
              signal,
            }),
        );
      } else {
        const port = boundedInteger(args.port, 1, 65_535, 25);
        if (port === undefined) return;
        const verifyUsers = boundedStringArray(args.verifyUsers, 10, 128);
        if (!verifyUsers) return "Error: The VRFY user list is invalid.";
        result = await withSentinelAttackConcurrency(
          `${context.caseId}\n${context.runId}`,
          signal,
          () =>
            smtpPosture({
              host: context.host,
              port,
              timeoutMs: timeout,
              signal,
              ...(verifyUsers.length && { verifyUsers }),
              ...(relayRecipient && { relayRecipient }),
              ...(mailFrom && { mailFrom }),
            }),
        );
      }
      if (result === undefined) return "Error: The email posture check failed.";
      const evidence = saveEvidence(scope, context, {
        kind: "email",
        title: `Email ${selected} ${domain}`.slice(0, 256),
        summary: `${selected} posture for ${domain}.`,
        body: JSON.stringify(result, null, 2),
        requestId: args.requestId.toLowerCase(),
        metadata: { check: selected as string, domain },
      });
      return project(evidence, { check: selected, result });
    }
  } catch {
    return "Error: The active Sentinel attack tool failed.";
  }
  return;
}
