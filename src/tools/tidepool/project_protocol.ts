/**
 * Defines the project messages exchanged with Tidepool.
 *
 * @module
 */

export const TIDEPOOL_PROJECTS_PATH = "/projects";

export type ProjectReference =
  | { kind: "chat"; chatId: string }
  | { kind: "canvas"; chatId: string; outputId: string }
  | { kind: "image"; chatId: string; messageId: string };

export type ProjectItem =
  & { id: string; label: string }
  & (
    | ProjectReference
    | { kind: "file"; bytes: number }
  );

export interface TidepoolProject {
  id: string;
  name: string;
  items: ProjectItem[];
}
