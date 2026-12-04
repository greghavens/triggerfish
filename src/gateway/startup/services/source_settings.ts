import { readConfigYaml, writeConfigYaml } from "../../../core/config_io.ts";
import { authenticatedChatEndpoint } from "../../../core/owner_socket.ts";
import { resolveConfigPath } from "../../../cli/config/paths.ts";
import { sourceSettings, validateSources } from "../../../core/security/intake_settings.ts";
import type { TriggerFishConfig } from "../../../core/config_types.ts";
import type { ClassificationLevel } from "../../../core/types/classification.ts";
import type { TidepoolConfigHandler } from "../../../tools/tidepool/host/host_config.ts";

export function editableSourceSettings(handler: TidepoolConfigHandler, config: TriggerFishConfig, base: string, paths: Map<string,ClassificationLevel>): TidepoolConfigHandler {
  return {...handler,
    async getSection(section) {
      const data = await handler.getSection(section);
      if (section !== "classification") return data;
      return {...data, sourceSettings:sourceSettings(config)};
    },
    async updateSection(section, values) {
      if (section !== "classification" || !authenticatedChatEndpoint()) return await handler.updateSection(section,values);
      try {
        const next = validateSources(values.sourceSettings);
        const file = resolveConfigPath(base);
        const raw = Deno.readTextFileSync(file);
        const parsed = readConfigYaml(file);
        if (!parsed.ok) throw new Error(parsed.error);
        const stored = parsed.value as unknown as TriggerFishConfig;
        if (JSON.stringify(sourceSettings(stored)) !== JSON.stringify(values.previous)) throw new Error("Classification settings changed. Reopen this section and try again.");
        const fs = { ...stored.filesystem, paths:next.directories, clipboard:next.clipboard, uploads:next.uploads };
        const domains = { ...stored.web?.domains, classifications:next.addresses };
        const result = await writeConfigYaml(file,{...stored,filesystem:fs,web:{...stored.web,domains}},() => !!authenticatedChatEndpoint() && Deno.readTextFileSync(file) === raw);
        if (!result.ok) throw new Error(result.error);
        Object.assign(config,{filesystem:{...config.filesystem, ...fs}, web:{...config.web,domains:{...config.web?.domains,classifications:next.addresses}}});
        paths.clear();
        for (const [path,v] of Object.entries(next.directories)) paths.set(path,v);
        return {valid:true,errors:[]};
      } catch (e) {return {valid:false,errors:[{field:"classification",message:e instanceof Error?e.message:"Could not save classification settings."}]};}
    }
  };
}
