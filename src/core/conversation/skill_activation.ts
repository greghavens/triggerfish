/**
 * Bounded record of an owner skill activation.
 *
 * An activated skill's instructions apply only inside the authorized turn
 * that activated it, as transient per-request user data. What a conversation
 * keeps is only this marker: the skill ID and reviewed revision, never the
 * instructions. Older records that stored the full activation message are
 * projected to the same marker wherever saved history becomes model context.
 *
 * @module
 */

export const MAX_PROMPT_SKILLS = 8;

const selector = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const revisionPattern = /^[0-9a-f]{64}$/;

/** Prefix that identifies a saved skill activation marker. */
export const SKILL_ACTIVATION_MARKER_PREFIX = "[Skill activation] ";

/** The saved, bounded record of one activation. Carries no skill content. */
export function skillActivationMarker(id: string, revision: string): string {
  if (!selector.test(id) || !revisionPattern.test(revision)) {
    throw new Error("Invalid skill activation.");
  }
  return SKILL_ACTIVATION_MARKER_PREFIX +
    `The session owner activated the installed skill ${id} (revision ${revision}) for one turn. ` +
    "Its instructions applied only to that turn and are not part of this conversation.";
}

const withheldMarker = SKILL_ACTIVATION_MARKER_PREFIX +
  "The session owner activated an installed skill for one turn. " +
  "Its instructions applied only to that turn and are not part of this conversation.";

// The full message earlier versions saved as an ordinary user turn.
const legacyLead = "The session owner activated the installed skill ";
const legacyProvenance = "\n\nSkill provenance: ";
const legacyFence = "<<<EXTERNAL_METADATA";

/** Whether saved user text is a full skill activation message from an earlier version. */
export function isStoredSkillActivation(text: unknown): text is string {
  return typeof text === "string" && text.startsWith(legacyLead) &&
    text.includes(legacyProvenance) && text.includes(legacyFence);
}

/**
 * Project saved user text for model context: an earlier full activation
 * message becomes its bounded marker, with no instructions; any other text is
 * returned unchanged.
 */
export function projectStoredSkillActivation<T>(content: T): T | string {
  if (!isStoredSkillActivation(content)) return content;
  const id =
    /^The session owner activated the installed skill ([^\s]+) for this session\./
      .exec(content)?.[1];
  // Only the provenance line, which precedes the fenced instructions, is read.
  const start = content.indexOf(legacyProvenance) + legacyProvenance.length;
  const end = content.indexOf("\n", start);
  let revision: unknown;
  try {
    revision = JSON.parse(content.slice(start, end < 0 ? undefined : end))
      ?.revision;
  } catch {
    // An unreadable provenance line yields the generic marker.
  }
  return id && selector.test(id) && typeof revision === "string" &&
      revisionPattern.test(revision)
    ? skillActivationMarker(id, revision)
    : withheldMarker;
}

/** A selected prompt mention carries only the skill ID and reviewed revision. */
export interface PromptSkillReference {
  readonly id: string;
  readonly revision: string;
}

export function parsePromptSkillReference(
  value: unknown,
): PromptSkillReference | undefined {
  if (
    !value || typeof value !== "object" || !("id" in value) ||
    !("revision" in value) ||
    typeof value.id !== "string" || !selector.test(value.id) ||
    typeof value.revision !== "string" ||
    !revisionPattern.test(value.revision) ||
    Object.keys(value).length !== 2
  ) return;
  return { id: value.id, revision: value.revision };
}

/** Parse a bounded list of independently selected, distinct skill references. */
export function parsePromptSkillReferences(
  value: unknown,
): readonly PromptSkillReference[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_PROMPT_SKILLS) return;
  const references: PromptSkillReference[] = [];
  const ids = new Set<string>();
  for (const item of value) {
    const reference = parsePromptSkillReference(item);
    if (!reference || ids.has(reference.id)) return;
    ids.add(reference.id);
    references.push(reference);
  }
  return references;
}

function matchedSkillIds(text: string, ids: readonly string[]): Set<string> {
  const found = new Set<string>();
  // Prefer the exact dotted skill ID over a shorter ID followed by sentence punctuation.
  const longestFirst = [...ids].sort((a, b) => b.length - a.length);
  for (const match of text.matchAll(/(?<![\w/:@-])@([A-Za-z0-9][A-Za-z0-9._-]*)(?![\w./-]|:\S)/g)) {
    const token = match[1];
    const id = longestFirst.find((id) =>
      token === id || (token.startsWith(id) && /^\.+$/.test(token.slice(id.length)))
    );
    if (id) found.add(id);
  }
  return found;
}

export function hasPromptSkillMention(text: string, id: string): boolean {
  return matchedSkillIds(text, [id]).has(id);
}

/** Keep only explicitly selected skills still mentioned in the editable prompt. */
export function mentionedSkills(selected: readonly PromptSkillReference[], text: string) {
  const ids = matchedSkillIds(text, selected.map(({ id }) => id));
  return selected.filter(({ id }) => ids.has(id));
}
