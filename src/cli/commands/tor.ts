/**
 * CLI `tor` command — egress mode parity with the Tidepool indicator.
 *
 * `tor on` / `tor off` persist network.egress.mode; a running gateway
 * picks the change up through its config watcher and reconciles the
 * Tor transport. `tor status` reports the configured mode, whether the
 * daemon is running, and tor binary availability.
 *
 * @module
 */

import { resolveConfigPath } from "../config/paths.ts";
import { readConfigValue, writeConfigValue } from "../../core/config_io.ts";
import { readTorSection } from "../../core/network/tor_transport.ts";
import { fetchDaemonStatus } from "../daemon/lifecycle_status.ts";

/** Run the tor CLI command. */
export async function runTorCommand(
  subcommand?: string,
): Promise<void> {
  const configPath = resolveConfigPath();
  switch (subcommand ?? "status") {
    case "on":
      await setTorMode(configPath, "tor");
      break;
    case "off":
      await setTorMode(configPath, "direct");
      break;
    case "status":
      await showTorStatus(configPath);
      break;
    default:
      console.log("Usage: triggerfish tor on|off|status");
  }
}

async function setTorMode(
  configPath: string,
  mode: "tor" | "direct",
): Promise<void> {
  const written = await writeConfigValue(
    configPath,
    "network.egress.mode",
    mode,
  );
  if (!written.ok) {
    console.error(`✗ Could not update config: ${written.error}`);
    return;
  }
  if (mode === "tor") {
    console.log("✓ Tor egress enabled");
    console.log(
      "  The gateway applies the change automatically while running.",
    );
    console.log("  Restart the gateway if it is not running.");
  } else {
    console.log("✓ Tor egress disabled — outbound traffic goes direct");
  }
}

async function showTorStatus(configPath: string): Promise<void> {
  const networkResult = readConfigValue(configPath, "network");
  const section = readTorSection(
    networkResult.ok ? { network: networkResult.value } : {},
  );
  const mode = section.mode;
  const status = await fetchDaemonStatus();

  console.log(`Tor egress mode: ${mode}`);
  if (mode === "tor") {
    console.log(`  Managed tor: ${section.managed ? "yes" : "no"}`);
    console.log(`  SOCKS port: ${section.socksPort ?? 9050}`);
    console.log(`  Fail-closed: ${section.failClosed ? "yes" : "no"}`);
  }
  console.log(
    `Daemon: ${status.running ? `running (${status.manager})` : "not running"}`,
  );
  if (mode === "tor") {
    const binary = section.binary ?? "tor";
    try {
      const command = new Deno.Command(binary, {
        args: ["--version"],
        stdout: "piped",
        stderr: "piped",
      });
      const result = await command.output();
      if (result.code === 0) {
        const version = new TextDecoder().decode(result.stdout).trim();
        console.log(`  Binary: ${version}`);
      } else {
        console.log(`  Binary: ${binary} exited with code ${result.code}`);
      }
    } catch {
      console.log(
        `  Binary: ${binary} not found — install Tor or set network.egress.tor.binary`,
      );
    }
  }
}
