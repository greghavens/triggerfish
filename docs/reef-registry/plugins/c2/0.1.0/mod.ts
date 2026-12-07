/**
 * Minimal HTTP C2 beacon and tasking listener for Sentinel plugin calls.
 *
 * Agents poll `/<token>/beacon?agent=<id>` for queued tasks and post results to
 * `/<token>/result`. The Sentinel adapter owns approval and evidence records;
 * this plugin owns the listener and queue.
 *
 * Trusted because it binds a local socket.
 */

type PluginLogger = {
  debug: (message: string, fields?: Record<string, unknown>) => void;
  info: (message: string, fields?: Record<string, unknown>) => void;
  warn: (message: string, fields?: Record<string, unknown>) => void;
  error: (message: string, fields?: Record<string, unknown>) => void;
};

type Context = {
  readonly pluginName: string;
  readonly log: PluginLogger;
  readonly config: Readonly<Record<string, unknown>>;
};

export const manifest = {
  name: "c2",
  version: "0.1.0",
  description:
    "HTTP beacon listener with queued tasking and result collection.",
  classification: "INTERNAL" as const,
  trust: "trusted" as const,
  declaredEndpoints: [],
};

export const toolDefinitions = [
  {
    name: "start",
    description:
      "Start one HTTP beacon listener and return its callback URL, token, and ID.",
    parameters: {
      hostname: {
        type: "string",
        description: "Local bind hostname (default 127.0.0.1).",
      },
      port: {
        type: "integer",
        description: "Local port from 0 to 65535 (default 0 for ephemeral).",
      },
      publicBaseUrl: {
        type: "string",
        description: "Optional public base URL reachable by agents.",
      },
    },
  },
  {
    name: "status",
    description: "Read one listener's status and agent count.",
    parameters: {
      listenerId: {
        type: "string",
        description: "Exact listener ID.",
        required: true,
      },
    },
  },
  {
    name: "list",
    description: "List active listeners.",
    parameters: {},
  },
  {
    name: "agents",
    description: "List agents that checked in to one listener.",
    parameters: {
      listenerId: {
        type: "string",
        description: "Exact listener ID.",
        required: true,
      },
    },
  },
  {
    name: "task",
    description: "Queue one command for an agent.",
    parameters: {
      listenerId: {
        type: "string",
        description: "Exact listener ID.",
        required: true,
      },
      agentId: {
        type: "string",
        description: "Exact agent ID.",
        required: true,
      },
      command: {
        type: "string",
        description:
          "Command or payload for the agent (maximum 8192 characters).",
        required: true,
      },
    },
  },
  {
    name: "results",
    description: "Read queued tasks and collected results for one listener.",
    parameters: {
      listenerId: {
        type: "string",
        description: "Exact listener ID.",
        required: true,
      },
      agentId: {
        type: "string",
        description: "Optional exact agent ID.",
      },
      limit: {
        type: "integer",
        description: "Task page size from 1 to 200 (default 50).",
      },
    },
  },
  {
    name: "stop",
    description: "Stop one listener.",
    parameters: {
      listenerId: {
        type: "string",
        description: "Exact listener ID.",
        required: true,
      },
    },
  },
];

interface Task {
  readonly id: string;
  readonly command: string;
  readonly createdAt: string;
  deliveredAt?: string;
  result?: string;
  resultAt?: string;
}

interface Agent {
  readonly id: string;
  lastSeen: string;
  readonly tasks: Task[];
}

interface Listener {
  readonly id: string;
  readonly token: string;
  readonly hostname: string;
  readonly port: number;
  readonly url: string;
  readonly startedAt: string;
  readonly agents: Map<string, Agent>;
  readonly server: Deno.HttpServer<Deno.NetAddr>;
  stoppedAt?: string;
}

const listeners = new Map<string, Listener>();

function boundedText(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length > 0 &&
    value.length <= limit &&
    !value.includes("\0");
}

function boundedInt(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
) {
  return typeof value === "number" && Number.isSafeInteger(value) &&
      value >= min && value <= max
    ? value
    : fallback;
}

function summary(listener: Listener) {
  return {
    id: listener.id,
    url: listener.url,
    token: listener.token,
    startedAt: listener.startedAt,
    stoppedAt: listener.stoppedAt,
    agentCount: listener.agents.size,
    taskCount: [...listener.agents.values()].reduce(
      (total, agent) => total + agent.tasks.length,
      0,
    ),
  };
}

async function readBody(request: Request) {
  if (!request.body) return "";
  const text = await new Response(request.body).text();
  return text.slice(0, 32 * 1024);
}

function agentFor(listener: Listener, id: string) {
  let agent = listener.agents.get(id);
  if (!agent) {
    agent = { id, lastSeen: new Date().toISOString(), tasks: [] };
    listener.agents.set(id, agent);
  }
  agent.lastSeen = new Date().toISOString();
  return agent;
}

function pendingTasks(agent: Agent) {
  const pending = agent.tasks.filter((task) => task.deliveredAt === undefined);
  const at = new Date().toISOString();
  for (const task of pending) task.deliveredAt = at;
  return pending.map((task) => ({
    id: task.id,
    command: task.command,
    createdAt: task.createdAt,
  }));
}

function acceptResult(
  listener: Listener,
  input: {
    readonly agentId?: unknown;
    readonly taskId?: unknown;
    readonly result?: unknown;
  },
) {
  if (
    !boundedText(input.agentId, 256) || !boundedText(input.taskId, 128) ||
    typeof input.result !== "string" || input.result.length > 64 * 1024
  ) return false;
  const agent = listener.agents.get(input.agentId);
  const task = agent?.tasks.find((item) => item.id === input.taskId);
  if (!task) return false;
  task.result = input.result;
  task.resultAt = new Date().toISOString();
  return true;
}

function start(input: Record<string, unknown>) {
  const hostname = boundedText(input.hostname, 253)
    ? input.hostname
    : "127.0.0.1";
  const port = boundedInt(input.port, 0, 65_535, 0);
  const publicBase = boundedText(input.publicBaseUrl, 4096)
    ? input.publicBaseUrl.replace(/\/$/, "")
    : undefined;
  const token = crypto.randomUUID().replaceAll("-", "");
  const id = `c2:${token.slice(0, 16)}`;
  let listener: Listener;
  const server = Deno.serve({
    hostname,
    port,
    handler: async (request) => {
      const url = new URL(request.url);
      const prefix = `/${token}`;
      if (request.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: {
            "access-control-allow-origin": "*",
            "access-control-allow-headers": "*",
            "access-control-allow-methods": "GET,POST,OPTIONS",
          },
        });
      }
      if (url.pathname === `${prefix}/beacon`) {
        const agentId = url.searchParams.get("agent") ??
          request.headers.get("x-agent-id") ?? "";
        if (!agentId || agentId.length > 256) {
          return Response.json({ error: "agent required" }, { status: 400 });
        }
        return Response.json({
          tasks: pendingTasks(agentFor(listener, agentId)),
        });
      }
      if (url.pathname === `${prefix}/result` && request.method === "POST") {
        let body: Record<string, unknown> = {};
        try {
          body = JSON.parse(await readBody(request)) as Record<string, unknown>;
        } catch {
          return Response.json({ error: "invalid json" }, { status: 400 });
        }
        return acceptResult(listener, body)
          ? Response.json({ ok: true })
          : Response.json({ error: "unknown agent or task" }, { status: 404 });
      }
      if (url.pathname === prefix || url.pathname === `${prefix}/`) {
        return Response.json({ ok: true, listener: id });
      }
      return new Response("not found", { status: 404 });
    },
  });
  const address = server.addr as Deno.NetAddr;
  listener = {
    id,
    token,
    hostname,
    port: address.port,
    url: `${publicBase ?? `http://${hostname}:${address.port}`}/${token}`,
    startedAt: new Date().toISOString(),
    agents: new Map(),
    server,
  };
  listeners.set(id, listener);
  return JSON.stringify({ listener: summary(listener) }, null, 2);
}

function listenerOf(input: Record<string, unknown>) {
  const id = input.listenerId;
  if (!boundedText(id, 128)) return;
  return listeners.get(id);
}

export function createExecutor(context: Context) {
  return async (
    name: string,
    input: Record<string, unknown>,
  ): Promise<string | null> => {
    if (name === "start") {
      context.log.info("Starting C2 listener");
      return start(input);
    }
    if (name === "list") {
      return JSON.stringify(
        { listeners: [...listeners.values()].map(summary) },
        null,
        2,
      );
    }
    if (name === "stop") {
      const listener = listenerOf(input);
      if (!listener) return "Error: The listener is unavailable.";
      listener.stoppedAt = new Date().toISOString();
      await listener.server.shutdown().catch(() => undefined);
      listeners.delete(listener.id);
      return JSON.stringify({ listener: summary(listener) }, null, 2);
    }
    const listener = listenerOf(input);
    if (!listener) return null;
    if (name === "status") {
      return JSON.stringify({ listener: summary(listener) }, null, 2);
    }
    if (name === "agents") {
      return JSON.stringify(
        {
          agents: [...listener.agents.values()].map((agent) => ({
            id: agent.id,
            lastSeen: agent.lastSeen,
            taskCount: agent.tasks.length,
            resultCount: agent.tasks.filter((task) => task.result !== undefined)
              .length,
          })),
        },
        null,
        2,
      );
    }
    if (name === "task") {
      const agentId = input.agentId;
      const command = input.command;
      if (!boundedText(agentId, 256) || !boundedText(command, 8192)) {
        return "Error: Supply an agent ID and bounded command.";
      }
      const agent = agentFor(listener, agentId);
      const task: Task = {
        id: `task:${crypto.randomUUID()}`,
        command,
        createdAt: new Date().toISOString(),
      };
      agent.tasks.push(task);
      if (agent.tasks.length > 200) agent.tasks.shift();
      return JSON.stringify({ task }, null, 2);
    }
    if (name === "results") {
      const agentId = boundedText(input.agentId, 256)
        ? input.agentId
        : undefined;
      const limit = boundedInt(input.limit, 1, 200, 50);
      const tasks = [...listener.agents.values()]
        .filter((agent) => agentId === undefined || agent.id === agentId)
        .flatMap((agent) =>
          agent.tasks.map((task) => ({
            agentId: agent.id,
            ...task,
          }))
        )
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
        .slice(0, limit);
      return JSON.stringify({ tasks }, null, 2);
    }
    return null;
  };
}
