/** @module core/types/classification_settings */

import type { ClassificationLevel } from "./classification.ts";

/** The gateway publishes selectors, never writable configuration paths. */
export interface RuleSelector {
  kind: string;
  scope: string;
  scopeLabel?: string;
  initialLevel?: ClassificationLevel;
  field?: string;
  choices?: readonly string[];
  free?: boolean;
  required?: boolean;
  levels?: readonly ClassificationLevel[];
  minimums?: Readonly<Record<string, ClassificationLevel>>;
}
export interface ClassificationRule {
  kind: string;
  scope: string;
  target: string;
  level: string;
}
export interface ClassificationSettings {
  clipboard: string;
  uploads: string;
  rules: ClassificationRule[];
}

export interface ClassificationEditor {
  kinds: readonly string[];
  settings: ClassificationSettings;
  selectors: readonly RuleSelector[];
}
