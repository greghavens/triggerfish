/** Capability tiers, operator grants, and bounded budgets for active Sentinel tools. */
import { dirname, join } from "node:path";
import { redactCredentialText } from "../core/logger/redactor.ts";

export const sentinelAttackTiers = [
  "observe",
  "active-safe",
  "state-changing",
  "credential",
  "destructive",
] as const;
export type SentinelAttackTier = typeof sentinelAttackTiers[number];

export interface SentinelAttackToolPolicy {
  readonly tier: SentinelAttackTier;
  readonly summary: string;
}

/**
 * Every active Sentinel tool and the least destructive tier it needs.
 * A tool may ask for a higher tier per call (for example a non-idempotent
 * HTTP method or a destructive command).
 */
export const sentinelAttackToolPolicies = {
  sentinel_http_request: {
    tier: "active-safe",
    summary: "Stateful HTTP exchanges with a bounded cookie jar.",
  },
  sentinel_probe_compare: {
    tier: "observe",
    summary: "Compare two saved HTTP probes or evidence records.",
  },
  sentinel_oast: {
    tier: "state-changing",
    summary: "Start and inspect HTTP/DNS out-of-band callback listeners.",
  },
  sentinel_tls_inspect: {
    tier: "observe",
    summary: "Read one TLS endpoint's certificate and negotiated details.",
  },
  sentinel_dns_query: {
    tier: "active-safe",
    summary: "Resolve bounded DNS names and record types.",
  },
  sentinel_port_scan: {
    tier: "active-safe",
    summary: "Scan one assigned host on a bounded TCP port list.",
  },
  sentinel_crawl: {
    tier: "active-safe",
    summary: "Crawl one same-origin site within page and depth limits.",
  },
  sentinel_content_discovery: {
    tier: "active-safe",
    summary: "Probe a bounded path list and report distinct responses.",
  },
  sentinel_raw_probe: {
    tier: "active-safe",
    summary: "Send bounded TCP or UDP bytes and read a response.",
  },
  sentinel_command: {
    tier: "state-changing",
    summary: "Run one allowlisted command with a bounded timeout.",
  },
  sentinel_auth_test: {
    tier: "credential",
    summary: "Try bounded credential pairs against one auth endpoint.",
  },
  sentinel_technique_run: {
    tier: "state-changing",
    summary: "Run one ATT&CK technique command and read defense coverage.",
  },
  sentinel_cloud_check: {
    tier: "active-safe",
    summary: "Check one bounded cloud metadata endpoint.",
  },
  sentinel_identity_check: {
    tier: "credential",
    summary: "Query LDAP, SMB, or Kerberos identity behavior.",
  },
  sentinel_email_posture: {
    tier: "active-safe",
    summary: "Read SPF, DKIM, DMARC, and SMTP posture.",
  },
  sentinel_plugin_list: {
    tier: "observe",
    summary: "List enabled framework plugin tools for the assignment.",
  },
  sentinel_plugin_call: {
    tier: "state-changing",
    summary: "Run one enabled framework plugin tool under the assignment.",
  },
} as const satisfies Record<string, SentinelAttackToolPolicy>;

export type SentinelAttackToolName = keyof typeof sentinelAttackToolPolicies;

export function isSentinelAttackTool(
  name: string,
): name is SentinelAttackToolName {
  return Object.hasOwn(sentinelAttackToolPolicies, name);
}

export function sentinelAttackToolTier(
  name: SentinelAttackToolName,
): SentinelAttackTier {
  return sentinelAttackToolPolicies[name].tier;
}

const defaultTiers: readonly SentinelAttackTier[] = [
  "observe",
  "active-safe",
];

export interface SentinelAttackPolicy {
  readonly tiers: readonly SentinelAttackTier[];
  readonly note?: string;
  readonly updatedAt?: string;
}

export interface SentinelAttackPolicyGrant {
  readonly caseId: string;
  readonly runId: string;
  readonly tiers: readonly SentinelAttackTier[];
  readonly note?: string;
  readonly requestId: string;
}

interface PolicyStore {
  readonly version: 1;
  readonly grants: readonly (SentinelAttackPolicyGrant & {
    readonly id: string;
    readonly updatedAt: string;
  })[];
}

const EMPTY_POLICY: PolicyStore = { version: 1, grants: [] };
const MAX_GRANTS = 128;
const MAX_TIERS = sentinelAttackTiers.length;

function policyPath(snapshotPath: string) {
  return join(dirname(snapshotPath), "sentinel-attack-policy.json");
}

function readPolicyStore(snapshotPath: string): PolicyStore {
  try {
    const parsed = JSON.parse(Deno.readTextFileSync(policyPath(snapshotPath)));
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.grants)) {
      return EMPTY_POLICY;
    }
    return parsed as PolicyStore;
  } catch {
    return EMPTY_POLICY;
  }
}

function writePolicyStore(snapshotPath: string, store: PolicyStore) {
  const target = policyPath(snapshotPath);
  const temporary = `${target}.${crypto.randomUUID()}.tmp`;
  Deno.writeTextFileSync(temporary, JSON.stringify(store), { mode: 0o600 });
  Deno.renameSync(temporary, target);
}

function validTier(value: unknown): value is SentinelAttackTier {
  return typeof value === "string" &&
    sentinelAttackTiers.some((tier) => tier === value);
}

function validTierList(value: unknown): value is readonly SentinelAttackTier[] {
  return Array.isArray(value) && value.length <= MAX_TIERS &&
    new Set(value).size === value.length && value.every(validTier);
}

/** Read the exact grant for one case run, or the conservative default. */
export function readSentinelAttackPolicy(
  snapshotPath: string,
  caseId: string,
  runId: string,
): SentinelAttackPolicy {
  const grant = readPolicyStore(snapshotPath).grants.find((item) =>
    item.caseId === caseId && item.runId === runId
  );
  return grant
    ? {
      tiers: [...grant.tiers].sort(),
      ...(grant.note && { note: grant.note }),
      updatedAt: grant.updatedAt,
    }
    : { tiers: [...defaultTiers].sort() };
}

export function attackTierGranted(
  policy: SentinelAttackPolicy | undefined,
  tier: SentinelAttackTier,
) {
  return (policy?.tiers ?? defaultTiers).includes(tier);
}

/** Replace the exact case-run tier set. Repeating a request ID is idempotent. */
export function recordSentinelAttackPolicy(
  snapshotPath: string,
  input: SentinelAttackPolicyGrant,
) {
  if (
    !input.caseId.trim() || input.caseId.length > 512 ||
    !input.runId.trim() || input.runId.length > 256 ||
    !validTierList(input.tiers) ||
    !input.requestId.trim() || input.requestId.length > 128 ||
    (input.note !== undefined &&
      (!input.note.trim() || input.note.length > 1000 ||
        input.note.includes("\0") ||
        redactCredentialText(input.note) !== input.note))
  ) return;

  const current = readPolicyStore(snapshotPath);
  const existing = current.grants.find((grant) =>
    grant.requestId === input.requestId
  );
  if (existing) return existing;
  const grants = current.grants.filter((grant) =>
    !(grant.caseId === input.caseId && grant.runId === input.runId)
  );
  if (grants.length >= MAX_GRANTS) return;
  const record = {
    ...input,
    tiers: [...input.tiers].sort(),
    id: `attack-policy:${crypto.randomUUID()}`,
    updatedAt: new Date().toISOString(),
  };
  writePolicyStore(snapshotPath, {
    version: 1,
    grants: [...grants, record],
  });
  return record;
}

export const attackBudgetLimits = {
  windowMs: 60_000,
  perWindow: 240,
  perRun: 2_000,
  maxConcurrent: 4,
} as const;

interface BudgetEvent {
  readonly at: number;
  readonly key: string;
  readonly tool: string;
  readonly cost: number;
}

interface BudgetStore {
  readonly version: 1;
  readonly events: readonly BudgetEvent[];
}

const EMPTY_BUDGET: BudgetStore = { version: 1, events: [] };
const MAX_BUDGET_EVENTS = 4096;

function budgetPath(snapshotPath: string) {
  return join(dirname(snapshotPath), "sentinel-attack-budget.json");
}

function readBudgetStore(snapshotPath: string): BudgetStore {
  try {
    const parsed = JSON.parse(Deno.readTextFileSync(budgetPath(snapshotPath)));
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.events)) {
      return EMPTY_BUDGET;
    }
    return parsed as BudgetStore;
  } catch {
    return EMPTY_BUDGET;
  }
}

function writeBudgetStore(snapshotPath: string, store: BudgetStore) {
  const target = budgetPath(snapshotPath);
  const temporary = `${target}.${crypto.randomUUID()}.tmp`;
  Deno.writeTextFileSync(temporary, JSON.stringify(store), { mode: 0o600 });
  Deno.renameSync(temporary, target);
}

export interface SentinelAttackBudgetResult {
  readonly ok: boolean;
  readonly remainingWindow: number;
  readonly remainingRun: number;
}

/** Read current budget usage without reserving anything. */
export function readSentinelAttackBudget(
  snapshotPath: string,
  input: {
    readonly caseId: string;
    readonly runId: string;
    readonly now?: number;
  },
) {
  const now = input.now ?? Date.now();
  const key = `${input.caseId}\n${input.runId}`;
  const events = readBudgetStore(snapshotPath).events.filter((event) =>
    event.key === key
  );
  const windowCost = events.filter((event) =>
    now - event.at < attackBudgetLimits.windowMs
  ).reduce((total, event) => total + event.cost, 0);
  const runCost = events.reduce((total, event) => total + event.cost, 0);
  return {
    usedWindow: windowCost,
    usedRun: runCost,
    remainingWindow: Math.max(0, attackBudgetLimits.perWindow - windowCost),
    remainingRun: Math.max(0, attackBudgetLimits.perRun - runCost),
    ...attackBudgetLimits,
  };
}

/** Reserve a bounded cost before doing network work. */
export function takeSentinelAttackBudget(
  snapshotPath: string,
  input: {
    readonly caseId: string;
    readonly runId: string;
    readonly tool: string;
    readonly cost: number;
    readonly now?: number;
  },
): SentinelAttackBudgetResult {
  const now = input.now ?? Date.now();
  const key = `${input.caseId}\n${input.runId}`;
  const cost = Number.isSafeInteger(input.cost) && input.cost > 0
    ? input.cost
    : 0;
  const store = readBudgetStore(snapshotPath);
  const runEvents = store.events.filter((event) => event.key === key);
  const windowEvents = runEvents.filter((event) =>
    now - event.at < attackBudgetLimits.windowMs
  );
  const windowCost = windowEvents.reduce(
    (total, event) => total + event.cost,
    0,
  );
  const runCost = runEvents.reduce((total, event) => total + event.cost, 0);
  const remainingWindow = Math.max(
    0,
    attackBudgetLimits.perWindow - windowCost,
  );
  const remainingRun = Math.max(0, attackBudgetLimits.perRun - runCost);
  if (cost === 0 || cost > remainingWindow || cost > remainingRun) {
    return { ok: cost === 0, remainingWindow, remainingRun };
  }
  const events = [
    ...store.events.filter((event) =>
      event.key !== key || now - event.at < attackBudgetLimits.windowMs * 5
    ),
    { at: now, key, tool: input.tool, cost },
  ].slice(-MAX_BUDGET_EVENTS);
  writeBudgetStore(snapshotPath, { version: 1, events });
  return {
    ok: true,
    remainingWindow: remainingWindow - cost,
    remainingRun: remainingRun - cost,
  };
}

interface Waiter {
  readonly signal?: AbortSignal;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
  readonly onAbort?: () => void;
}

const activeWorkers = new Map<string, number>();
const workerWaiters = new Map<string, Waiter[]>();

function drain(key: string) {
  const limit = attackBudgetLimits.maxConcurrent;
  while ((activeWorkers.get(key) ?? 0) < limit) {
    const waiter = workerWaiters.get(key)?.shift();
    if (!waiter) break;
    if (waiter.signal?.aborted) {
      waiter.reject(waiter.signal.reason ?? new Error("aborted"));
      continue;
    }
    if (waiter.onAbort) {
      waiter.signal?.removeEventListener("abort", waiter.onAbort);
    }
    activeWorkers.set(key, (activeWorkers.get(key) ?? 0) + 1);
    waiter.resolve();
  }
}

function release(key: string) {
  const count = (activeWorkers.get(key) ?? 1) - 1;
  if (count <= 0) activeWorkers.delete(key);
  else activeWorkers.set(key, count);
  drain(key);
}

/** Bound concurrent network work within one case run. */
export async function withSentinelAttackConcurrency<T>(
  key: string,
  signal: AbortSignal | undefined,
  task: () => Promise<T>,
): Promise<T> {
  if (!signal) {
    const wait = Promise.withResolvers<void>();
    const queue = workerWaiters.get(key) ?? [];
    workerWaiters.set(key, [...queue, {
      resolve: wait.resolve,
      reject: wait.reject,
    }]);
    drain(key);
    await wait.promise;
  } else if (signal.aborted) {
    throw signal.reason ?? new Error("aborted");
  } else {
    const wait = Promise.withResolvers<void>();
    const onAbort = () => {
      const queue = workerWaiters.get(key) ?? [];
      const index = queue.findIndex((item) => item.resolve === wait.resolve);
      if (index !== -1) queue.splice(index, 1);
      wait.reject(signal.reason ?? new Error("aborted"));
    };
    const queue = workerWaiters.get(key) ?? [];
    workerWaiters.set(key, [...queue, {
      resolve: wait.resolve,
      reject: wait.reject,
      signal,
      onAbort,
    }]);
    signal.addEventListener("abort", onAbort, { once: true });
    drain(key);
    await wait.promise;
  }
  try {
    return await task();
  } finally {
    release(key);
  }
}
