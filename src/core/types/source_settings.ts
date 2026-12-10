/** @module core/types/source_settings */

import type { ClassificationLevel } from "./classification.ts";
export interface SourceSettings {
  clipboard: ClassificationLevel;
  uploads: ClassificationLevel;
  directories: Record<string, ClassificationLevel>;
  addresses: { pattern: string; classification: ClassificationLevel }[];
}
