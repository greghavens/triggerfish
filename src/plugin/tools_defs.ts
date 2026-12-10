/**
 * Plugin management tool definitions.
 *
 * Constant array of ToolDefinition objects describing the plugin_list,
 * plugin_install, plugin_reload, and plugin_scan tools available to the agent.
 *
 * @module
 */

import type { ToolDefinition } from "../core/types/tool.ts";

/** Tool definitions for plugin management. */
export const PLUGIN_TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: "plugin_list",
    description:
      "List all registered plugins with their name, version, classification, manifest trust level, namespaced tools, and source path.",
    parameters: {},
  },
  {
    name: "plugin_install",
    description:
      "Load a plugin from ~/.triggerfish/plugins/<name>/mod.ts. Requires an enabled: true entry for the plugin in the user's plugin configuration. The plugin is security-scanned and validated before activation, and its manifest name must equal <name>. Without trust: trusted in the config entry, the host never imports the module and it runs entirely in a restricted worker (network limited to its declared endpoints). With config trust: trusted, the module is imported in the gateway process (its top-level code runs with process permissions) even if its manifest declares sandboxed; the manifest then decides whether tool execution runs in the host or the restricted worker.",
    parameters: {
      name: {
        type: "string",
        description:
          "Plugin name. The plugin is always loaded from ~/.triggerfish/plugins/<name>/mod.ts",
        required: true,
      },
      path: {
        type: "string",
        description:
          "Optional absolute path to the plugin directory. Must resolve to ~/.triggerfish/plugins/<name>; any other directory is rejected.",
      },
    },
  },
  {
    name: "plugin_reload",
    description:
      "Reload a currently registered plugin from its original source directory, repeating every plugin_install check. Use after modifying plugin source code. If the reload fails, the old version is restored only when the plugin's config entry is enabled: true and trust: trusted; otherwise the plugin is deactivated.",
    parameters: {
      name: {
        type: "string",
        description: "Name of the plugin to reload",
        required: true,
      },
    },
  },
  {
    name: "plugin_scan",
    description:
      "Run the security scanner on a plugin directory before installing. Returns warnings about dangerous patterns (eval, prompt injection, subprocess calls, etc.). Use this to validate a plugin you just built before calling plugin_install.",
    parameters: {
      path: {
        type: "string",
        description: "Absolute path to the plugin directory containing mod.ts",
        required: true,
      },
    },
  },
];
