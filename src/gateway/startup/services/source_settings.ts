import { readConfigYaml, writeConfigYaml } from "../../../core/config_io.ts";
import { authenticatedChatEndpoint } from "../../../core/owner_socket.ts";
import { resolveConfigPath } from "../../../cli/config/paths.ts";
import {
  sourceSettings,
  validateSources,
} from "../../../core/security/intake_settings.ts";
import {
  applyClassificationSettings,
  classificationEditor,
  type ClassificationInventory,
} from "../../../core/security/classification_settings.ts";
import type { ClassificationSettings } from "../../../core/types/classification_settings.ts";
import type { TriggerFishConfig } from "../../../core/config_types.ts";
import type { ClassificationLevel } from "../../../core/types/classification.ts";
import type { TidepoolConfigHandler } from "../../../tools/tidepool/host/host_config.ts";
import { isDeepStrictEqual } from "node:util";

export function editableSourceSettings(
  handler: TidepoolConfigHandler,
  config: TriggerFishConfig,
  base: string,
  paths: Map<string, ClassificationLevel>,
  inventory: () => Promise<ClassificationInventory> = async () => ({}),
): TidepoolConfigHandler {
  const file = resolveConfigPath(base);
  function read() {
    const parsed = readConfigYaml(file);
    if (!parsed.ok) throw Error(parsed.error);
    return parsed.value;
  }
  return {
    ...handler,
    async getSection(section) {
      if (section !== "classification") return handler.getSection(section);
      if (!authenticatedChatEndpoint()) {
        throw Error("Owner connection required.");
      }
      const catalog = await inventory();
      if (!authenticatedChatEndpoint()) {
        throw Error("Owner connection required.");
      }
      const stored = read();
      return {
        editor: classificationEditor(stored, catalog),
        sourceSettings: sourceSettings(stored),
      };
    },
    async updateSection(section, values) {
      if (
        section !== "classification" || !authenticatedChatEndpoint()
      ) return handler.updateSection(section, values);
      try {
        const catalog = await inventory();
        const raw = Deno.readTextFileSync(file);
        const stored = read();
        let updated: Record<string, unknown>, restart = false;
        if (values.settings) {
          const change = applyClassificationSettings(
            stored,
            values.settings as ClassificationSettings,
            values.previous,
            catalog,
          );
          updated = change.config;
          restart = change.restart;
        } else {
          // Older clients edit only input sources.
          if (
            !isDeepStrictEqual(sourceSettings(stored), values.previous)
          ) {
            throw Error(
              "Classification settings changed. Reopen this section and try again.",
            );
          }
          const next = validateSources(values.sourceSettings);
          const existing = stored as unknown as TriggerFishConfig;
          updated = {
            ...stored,
            filesystem: {
              ...existing.filesystem,
              paths: next.directories,
              clipboard: next.clipboard,
              uploads: next.uploads,
            },
            web: {
              ...existing.web,
              domains: {
                ...existing.web?.domains,
                classifications: next.addresses,
              },
            },
          };
        }
        if (!isDeepStrictEqual(stored, updated)) {
          const result = await writeConfigYaml(
            file,
            updated,
            () =>
              !!authenticatedChatEndpoint() &&
              Deno.readTextFileSync(file) === raw,
          );
          if (!result.ok) throw Error(result.error);
        }
        const next = updated as unknown as TriggerFishConfig;
        // These consumers share live maps. Other services initialize their policies on gateway startup.
        Object.assign(config, {
          filesystem: next.filesystem,
          web: {
            ...config.web,
            domains: {
              ...config.web?.domains,
              classifications: next.web?.domains?.classifications,
            },
          },
        });
        paths.clear();
        for (
          const [path, v] of Object.entries(sourceSettings(next).directories)
        ) paths.set(path, v);
        return {
          valid: true,
          errors: [],
          restartRequired: restart,
          settings: classificationEditor(updated, catalog).settings,
        };
      } catch (e) {
        return {
          valid: false,
          errors: [{
            field: "classification",
            message: e instanceof Error
              ? e.message
              : "Could not save classification settings.",
          }],
        };
      }
    },
  };
}
