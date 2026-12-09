/**
 * Gateway startup — brings up the full Triggerfish runtime.
 *
 * Orchestrates the bootstrap, core infrastructure, tool infrastructure,
 * and service startup phases, then registers shutdown handlers and
 * keeps the process alive.
 *
 * @module
 */

import { bootstrapConfigAndLogging } from "./bootstrap.ts";
import { initializeCoreInfrastructure } from "./infra/core_infra.ts";
import { initializeToolInfrastructure } from "./tools/tool_infra.ts";
import { startServicesAndChannels } from "./service_startup.ts";
import { registerShutdownHandlers } from "./shutdown.ts";
import { startGatewayConfigReload } from "./services/config_reload.ts";

/**
 * Start the gateway server with scheduler and persistent cron storage.
 */
export async function startGatewayServer(): Promise<void> {
  const bootstrap = await bootstrapConfigAndLogging();
  const coreInfra = await initializeCoreInfrastructure(bootstrap);
  const torNetwork = coreInfra.torNetworkRef.value;
  if (torNetwork) {
    // Best-effort background bring-up: status events notify clients while
    // the transport supervises and retries on its own.
    void torNetwork.applyConfig().catch(() => {
      /* Controller logs failures; fail-closed blocks outbound. */
    });
  }
  const toolInfra = await initializeToolInfrastructure(bootstrap, coreInfra);
  coreInfra.deferredMemoryCheck.bind(toolInfra.memoryStore);
  const shutdownDeps = await startServicesAndChannels(
    bootstrap,
    coreInfra,
    toolInfra,
  );
  if (torNetwork) shutdownDeps.torNetwork = torNetwork;
  registerShutdownHandlers({
    ...shutdownDeps,
    stopConfigReload: startGatewayConfigReload(
      bootstrap,
      toolInfra,
      torNetwork ?? undefined,
    ),
  });
  // Keep running until interrupted
  await new Promise(() => {}); // Never resolves — signal handler calls Deno.exit()
}

/** @deprecated Use startGatewayServer instead */
export const runStart = startGatewayServer;
