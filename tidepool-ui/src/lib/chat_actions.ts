export type ChatAction = {
  view: "connect" | "models" | "agents" | "help" | "recover" | "conversation" | "owner";
  value?: string;
  unknown?: string;
};

const actions = new Map<string, ChatAction["view"]>([
  ["/connect", "connect"],
  ["/model", "models"], ["/models", "models"],
  ["/agent-profile", "agents"],
  ["/help", "help"],
  ["/recover", "recover"], ["/recover-team", "recover"], ["/recover-subagent", "recover"],
  ["/conversation", "conversation"],
]);

/** Standalone commands open controls directly. Existing complete commands still work. */
export function chatAction(input: string): ChatAction | undefined {
  const [command, provider, ...rest] = input.trim().split(/\s+/);
  const view = actions.get(command);
  if (!view) return;
  if (view === "connect" && provider && !rest.length && /^[a-z0-9][a-z0-9_.-]{0,63}$/.test(provider)) {
    return { view, value: provider };
  }
  if (provider) return;
  return { view, ...(view === "recover" && { value: command }) };
}

export function chatDestination(input: string) {
  switch (input.trim()) {
    case "/status": return "health" as const;
    case "/approve":
    case "/deny":
    case "/approvals": return "tools" as const;
    case "/skill": return "tools" as const;
    case "/cron": return "workflows" as const;
    case "/sentinel-agent":
    case "/sentinel-attack":
    case "/sentinel-retest":
    case "/sentinel-traffic":
    case "/sentinel-recheck": return "sentinel" as const;
    default: return undefined;
  }
}
