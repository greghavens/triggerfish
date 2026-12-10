/**
 * Defines the available skill tools and their argument schemas.
 *
 * @module
 */

import type { ToolDefinition } from "../../../core/types/tool.ts";

function buildReadSkillDef(): ToolDefinition {
  return {
    name: "read_skill",
    description:
      "Read the full content of a skill (SKILL.md) by type and name. " +
      "Use this to learn what a skill does, how to activate it, and what " +
      "tools it requires. Reading a skill never escalates the session " +
      "security level — use this instead of read_file when you need to " +
      "inspect skill instructions. " +
      "type must be BUNDLED (skills shipped with Triggerfish) or " +
      "USER_PROVIDED (skills installed or authored by the user).",
    parameters: {
      type: {
        type: "string",
        description: "Skill source type: BUNDLED or USER_PROVIDED",
        required: true,
        enum: ["BUNDLED", "USER_PROVIDED"],
      },
      skill_name: {
        type: "string",
        description:
          "Name of the skill to read (e.g. 'weather', 'deep-research')",
        required: true,
      },
    },
  };
}

const skillHistoryRunParams = {
  run_kind: {
    type: "string",
    description: "Optional background run kind, used with run_id",
    enum: ["delegated", "scheduled"],
  },
  run_id: { type: "string", description: "Optional exact background run ID" },
};

/** Tool definitions for skill reading operations. */
export function buildSkillToolDefinitions(): readonly ToolDefinition[] {
  return [buildReadSkillDef()];
}

/** The owner can discover currently eligible skills without activating one. */
export function buildSkillAdministrationToolDefinitions(): readonly ToolDefinition[] {
  return [{
    name: "list_skills",
    description:
      "List active skills from the current owner skill registry. The result includes skill names and sources, with no instruction content. A skill can be opened with read_skill.",
    parameters: {
      type: {
        type: "string",
        description: "Optional source filter",
        enum: ["BUNDLED", "USER_PROVIDED"],
      },
      after: {
        type: "string",
        description: "Skill name returned as next_after on the preceding page",
      },
      limit: {
        type: "integer",
        description: "Maximum number of skills to return, from 1 to 100",
      },
    },
  }, {
    name: "list_skill_usage",
    description:
      "List recent authorized loads of one skill from this owner conversation or one exact authorized background run. Returns saved message references and timestamps.",
    parameters: {
      ...buildReadSkillDef().parameters,
      limit: { type: "integer", description: "Maximum entries, from 1 to 50" },
      ...skillHistoryRunParams,
    },
  }, {
    name: "list_unavailable_skill_requests",
    description:
      "Count authorized requests for skills that were unavailable in this owner conversation or one exact authorized background run.",
    parameters: {
      limit: { type: "integer", description: "Maximum groups, from 1 to 50" },
      ...skillHistoryRunParams,
    },
  }, {
    name: "list_skill_visibility",
    description:
      "List reviewed agent profile grants for one named skill. Inherited profiles remain subject to their run's tool bindings.",
    parameters: {
      skill_name: buildReadSkillDef().parameters.skill_name,
    },
  }, {
    name: "inspect_skill_document",
    description:
      "Inspect the current skill instructions and list its approved reference documents. Select one exact file to open it without activating the skill. Requires the active owner session.",
    parameters: {
      ...buildReadSkillDef().parameters,
      file: {
        type: "string",
        description: "Optional path of one approved reference document",
      },
    },
  }, {
    name: "inspect_skill_draft",
    description:
      "Inspect one pending workspace skill draft by exact name. The fenced content is for owner review only. Use its SHA-256 digest when requesting approval.",
    parameters: {
      skill_name: {
        type: "string",
        description: "Exact pending draft name",
        required: true,
      },
    },
  }, {
    name: "approve_skill",
    description:
      "Request owner confirmation to approve one exact skill draft digest. Inspect the draft first so the owner can review it. Changing the draft requires a new approval.",
    parameters: {
      skill_name: {
        type: "string",
        description: "Exact pending draft name",
        required: true,
      },
      digest: {
        type: "string",
        description: "SHA-256 digest returned by inspect_skill_draft",
        required: true,
      },
    },
  }, {
    name: "withdraw_skill",
    description:
      "Request owner confirmation to withdraw the active approval for one exact workspace-authored skill digest. The draft and approval history are retained.",
    parameters: {
      skill_name: {
        type: "string",
        description: "Exact workspace-authored skill name",
        required: true,
      },
      digest: {
        type: "string",
        description: "Exact active digest returned by inspect_skill_draft",
        required: true,
      },
    },
  }, {
    name: "inspect_skill_revision",
    description:
      "Preview one exact workspace skill revision from a previously approved or withdrawn draft. Beside SKILL.md, SKILL.revision.md supplies an optional replacement body, SKILL.revision.description an optional description, and SKILL.revision.references.json an optional replacement array of { path, content } reference documents. An empty array removes all references. The preview preserves tool and network grants and leaves the proposed text inactive.",
    parameters: {
      skill_name: {
        type: "string",
        description: "Exact previously approved workspace skill name",
        required: true,
      },
    },
  }, {
    name: "stage_skill_revision",
    description:
      "Request owner confirmation to stage the reviewed body or description as a pending revision. Existing approval receipts are retained. The revision needs its own approval.",
    parameters: {
      skill_name: {
        type: "string",
        description: "Exact previously approved workspace skill name",
        required: true,
      },
      source_digest: {
        type: "string",
        description:
          "Previously approved source digest returned by inspect_skill_revision",
        required: true,
      },
      source_withdrawal_id: {
        type: "string",
        description:
          "Exact source withdrawal receipt from the preview, required when the source was withdrawn.",
      },
      revision_digest: {
        type: "string",
        description: "Proposed digest returned by inspect_skill_revision",
        required: true,
      },
    },
  }, {
    name: "inspect_skill_creation",
    description:
      "Read metadata and digests for one named skill creation proposal. Prepare either .proposals/<skill_name>.md or .proposals/<skill_name>.zip under the configured workspace skills directory. ZIP packages contain SKILL.md and optional text documents under references/. Review the proposal before requesting creation.",
    parameters: {
      skill_name: {
        type: "string",
        description: "Exact proposed skill name",
        required: true,
      },
    },
  }, {
    name: "create_skill",
    description:
      "Request owner confirmation to create an exact reviewed workspace proposal as a new pending skill. The draft needs its own approval before it can be activated.",
    parameters: {
      skill_name: {
        type: "string",
        description: "Exact proposed skill name",
        required: true,
      },
      proposal_digest: {
        type: "string",
        description: "Proposal SHA-256 returned by inspect_skill_creation",
        required: true,
      },
      draft_digest: {
        type: "string",
        description: "Pending draft SHA-256 returned by inspect_skill_creation",
        required: true,
      },
    },
  }];
}

/** @deprecated Use buildSkillToolDefinitions instead */
export const getSkillToolDefinitions = buildSkillToolDefinitions;
