/** @module gateway/startup/services/source_settings */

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
import { parseClassification, type ClassificationLevel } from "../../../core/types/classification.ts";
import type { TidepoolConfigHandler } from "../../../tools/tidepool/host/host_config.ts";
import { isDeepStrictEqual } from "node:util";
import { configuredReplyReviewer } from "../../../plugin/reply_review.ts";

const reviewPlugin = "jev-no-bullshit";

export function editableSourceSettings(
  handler: TidepoolConfigHandler,
  config: TriggerFishConfig,
  base: string,
  paths: Map<string, ClassificationLevel>,
  inventory: () => Promise<ClassificationInventory> = () => Promise.resolve({}),
): TidepoolConfigHandler {
  const file = resolveConfigPath(base);
  function read() {
    const parsed = readConfigYaml(file);
    if (!parsed.ok) throw Error(parsed.error);
    return parsed.value;
  }
  async function updateHonestyReview(values: Record<string, unknown>) {
    const enabled = values.honestyReviewEnabled;
    if (!authenticatedChatEndpoint() || typeof enabled !== "boolean" || Object.keys(values).length !== 1) {
      return {
        valid: false,
        errors: [{ field: "honestyReviewEnabled", message: "Could not save honesty review." }],
      };
    }
    const raw = Deno.readTextFileSync(file);
    const stored = read();
    const plugins = stored.plugins as TriggerFishConfig["plugins"];
    const next = {
      ...plugins,
      [reviewPlugin]: { ...plugins?.[reviewPlugin], enabled },
    };
    const saved = await writeConfigYaml(
      file,
      { ...stored, plugins: next },
      () => !!authenticatedChatEndpoint() && Deno.readTextFileSync(file) === raw,
    );
    if (!saved.ok) {
      return {
        valid: false,
        errors: [{ field: "honestyReviewEnabled", message: saved.error }],
      };
    }
    // Active orchestrators read this shared setting at the start of a turn.
    Object.assign(config, {
      plugins: {
        ...config.plugins,
        [reviewPlugin]: { ...config.plugins?.[reviewPlugin], enabled },
      },
    });
    return { valid: true, errors: [], honestyReviewEnabled: enabled };
  }

  return {
    ...handler,
    async getSection(section) {
      if (section === "general") {
        const data = await handler.getSection(section);
        return authenticatedChatEndpoint()
          ? { ...data, honestyReviewEnabled: configuredReplyReviewer(config.plugins?.[reviewPlugin]) !== false }
          : data;
      }
      if (section !== "classification") return handler.getSection(section);
      if (!authenticatedChatEndpoint()) {
        throw Error("Owner connection required.");
      }
      const catalog = await inventory();
      if (!authenticatedChatEndpoint()) {
        throw Error("Owner connection required.");
      }
      const stored = read();
      const editor = classificationEditor(stored, catalog);
      try {
        return { editor, sourceSettings: sourceSettings(stored) };
      } catch {
        // Older clients cannot express a malformed value. The editor retains it for repair.
        return { editor };
      }
    },
    async updateSection(section, values) {
      if (typeof values !== "object" || values === null || Array.isArray(values)) {
        return { valid: false, errors: [{ field: "_", message: "Settings values must be an object." }] };
      }
      if (section === "general" && Object.hasOwn(values, "honestyReviewEnabled")) {
        return await updateHonestyReview(values);
      }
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
          const [path, v] of Object.entries(next.filesystem?.paths ?? {})
        ) {
          const level = parseClassification(String(v));
          paths.set(path, level.ok ? level.value : "RESTRICTED");
        }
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
