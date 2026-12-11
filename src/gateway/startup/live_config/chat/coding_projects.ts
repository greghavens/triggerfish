/**
 * Live `coding_projects`: each coding request reads the project map once
 * and keeps that snapshot until it finishes.
 * @module
 */

import {
  codingNamePattern,
  type CodingProjectConfig,
  isCodingProject,
} from "../../../../core/coding_config.ts";
import type { TriggerFishConfig } from "../../../../core/config_types.ts";
import type { Logger } from "../../../../core/logger/mod.ts";
import { createLiveSection, type LiveSection } from "../live_section.ts";

/** The configured coding projects. */
export type CodingProjectMap = Readonly<Record<string, CodingProjectConfig>>;

/** Parse the project map; an invalid name or entry rejects the whole map. */
export function readCodingProjects(
  config: TriggerFishConfig,
): CodingProjectMap {
  const projects = config.coding_projects as unknown;
  if (projects === undefined) return {};
  if (!projects || typeof projects !== "object" || Array.isArray(projects)) {
    throw new Error("coding_projects must be a map of projects");
  }
  for (const [name, project] of Object.entries(projects)) {
    if (!codingNamePattern.test(name) || !isCodingProject(project)) {
      throw new Error(`coding_projects.${name} is not a valid project`);
    }
  }
  return projects as CodingProjectMap;
}

/** Track `coding_projects`; the next coding request uses the new map. */
export function createLiveCodingProjects(
  config: TriggerFishConfig,
  log: Logger,
): LiveSection<CodingProjectMap> {
  return createLiveSection({
    name: "coding_projects",
    keys: ["coding_projects"],
    initial: config,
    build: readCodingProjects,
    log,
  });
}
