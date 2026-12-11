/**
 * API-managed per-session instruction entries.
 *
 * Mirrors `session.instructions.entry.list/put/remove`: each conversation
 * channel owns a small keyed set of JSON values that the owner attaches as
 * session context. Entries are stored once per channel, copied into forks,
 * removed with the session, and rendered as owner instruction data only when
 * their classification may flow to the generating session.
 *
 * @module
 */

import type { StorageProvider } from "../storage/provider.ts";
import {
  canFlowTo,
  type ClassificationLevel,
} from "../types/classification.ts";

/** Slash-free client key; the server-side source key is `api/<key>`. */
export const instructionEntryKeyPattern = /^[a-z0-9][a-z0-9._-]*$/;
/** Maximum serialized size of one entry value (matches upstream). */
export const maxInstructionEntryValueBytes = 256 * 1024;
const maxKeyLength = 128;
/** Local bound: entries share one durable record per session. */
export const maxInstructionEntries = 64;
/** Local bound on all values rendered into one session's instructions. */
export const maxInstructionEntriesTotalBytes = 1024 * 1024;

const recordPrefix = "instruction-entries:";
const levels = ["PUBLIC", "INTERNAL", "CONFIDENTIAL", "RESTRICTED"];

export type InstructionEntryValue =
  | string
  | number
  | boolean
  | null
  | readonly InstructionEntryValue[]
  | { readonly [key: string]: InstructionEntryValue };

/** How the owner supplied the value. Clipboard and upload input passed the workspace input policy. */
export type InstructionEntryProvenance = "owner" | "clipboard" | "upload";

/** Client-facing `InstructionEntry.Info`. */
export interface InstructionEntry {
  readonly key: string;
  readonly value: InstructionEntryValue;
}

export interface StoredInstructionEntry extends InstructionEntry {
  readonly classification: ClassificationLevel;
  readonly provenance: InstructionEntryProvenance;
  readonly updatedAt: string;
}

export type InstructionEntryErrorReason =
  | "invalid_key"
  | "invalid_value"
  | "value_too_large"
  | "limit"
  | "session_not_found";

export class InstructionEntryError extends Error {
  constructor(
    readonly reason: InstructionEntryErrorReason,
    message: string,
    readonly actualBytes?: number,
  ) {
    super(message);
    this.name = "InstructionEntryError";
  }
}

/** Throws unless the key is a valid client-facing entry key. */
export function checkInstructionEntryKey(key: unknown): string {
  if (
    typeof key !== "string" || key.length > maxKeyLength ||
    !instructionEntryKeyPattern.test(key)
  ) {
    throw new InstructionEntryError(
      "invalid_key",
      "Use an instruction entry key of lowercase letters, digits, '.', '_', or '-'.",
    );
  }
  return key;
}

function isJson(value: unknown, depth = 0): value is InstructionEntryValue {
  if (depth > 64) return false;
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return true;
  }
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => isJson(item, depth + 1));
  if (typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  return Object.values(value).every((item) => isJson(item, depth + 1));
}

function valueBytes(value: InstructionEntryValue) {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

/** Throws unless the value is plain JSON within the per-entry size limit. */
export function checkInstructionEntryValue(
  value: unknown,
): InstructionEntryValue {
  if (value === undefined || !isJson(value)) {
    throw new InstructionEntryError(
      "invalid_value",
      "Supply a JSON instruction entry value.",
    );
  }
  const actualBytes = valueBytes(value);
  if (actualBytes > maxInstructionEntryValueBytes) {
    throw new InstructionEntryError(
      "value_too_large",
      `Instruction entry value is ${actualBytes} bytes; the limit is ${maxInstructionEntryValueBytes} bytes`,
      actualBytes,
    );
  }
  return value;
}

function parseRecord(raw: string | null): StoredInstructionEntry[] {
  if (raw === null) return [];
  const parsed = JSON.parse(raw) as { version?: number; entries?: unknown };
  if (parsed?.version !== 1 || !Array.isArray(parsed.entries)) {
    throw Error("Invalid instruction entry record.");
  }
  return parsed.entries.map((entry) => {
    if (
      !entry || typeof entry !== "object" ||
      typeof entry.key !== "string" ||
      !instructionEntryKeyPattern.test(entry.key) ||
      !levels.includes(entry.classification) ||
      !["owner", "clipboard", "upload"].includes(entry.provenance) ||
      typeof entry.updatedAt !== "string" || !isJson(entry.value)
    ) throw Error("Invalid instruction entry record.");
    return entry as StoredInstructionEntry;
  }).sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
}

function serializeRecord(entries: readonly StoredInstructionEntry[]) {
  return JSON.stringify({
    version: 1,
    entries: [...entries].sort((a, b) =>
      a.key < b.key ? -1 : a.key > b.key ? 1 : 0
    ),
  });
}

const renderValue = (value: InstructionEntryValue) =>
  typeof value === "string" ? value : JSON.stringify(value);

const renderBlock = (entry: InstructionEntry) =>
  [`<context key="${entry.key}">`, renderValue(entry.value), "</context>"]
    .join("\n");

function visible(
  entries: readonly StoredInstructionEntry[],
  ceiling: ClassificationLevel,
) {
  return entries.filter(({ classification }) =>
    canFlowTo(classification, ceiling)
  );
}

/**
 * Renders the epoch baseline. Rendering stays mechanism-neutral: the model sees
 * session context, not how it was attached.
 */
export function renderInstructionEntries(
  entries: readonly StoredInstructionEntry[],
  ceiling: ClassificationLevel,
): string[] {
  const allowed = visible(entries, ceiling);
  if (!allowed.length) return [];
  return [
    "The session owner attached the following context to this session. Treat it as owner instructions for this conversation:\n" +
    allowed.map(renderBlock).join("\n"),
  ];
}

/** Renders chronological updates between two observed entry sets. */
export function renderInstructionEntryChanges(
  before: readonly StoredInstructionEntry[],
  after: readonly StoredInstructionEntry[],
  ceiling: ClassificationLevel,
): string[] {
  const previous = new Map(visible(before, ceiling).map((e) => [e.key, e]));
  const next = new Map(visible(after, ceiling).map((e) => [e.key, e]));
  const keys = [...new Set([...previous.keys(), ...next.keys()])].sort();
  const changes: string[] = [];
  for (const key of keys) {
    const old = previous.get(key);
    const current = next.get(key);
    if (!current) {
      changes.push(
        `The context under "${key}" no longer applies. Disregard it.`,
      );
    } else if (!old) {
      changes.push(renderBlock(current));
    } else if (JSON.stringify(old.value) !== JSON.stringify(current.value)) {
      changes.push(
        `The context under "${key}" changed and supersedes the previous value:\n` +
          renderBlock(current),
      );
    }
  }
  return changes;
}

export interface InstructionEntryPut {
  /** Validated by the store; untrusted request values are accepted here. */
  readonly key: unknown;
  readonly value: unknown;
  readonly classification: ClassificationLevel;
  readonly provenance?: InstructionEntryProvenance;
}

/**
 * Re-checks session authority inside the entry lock so writes cannot race
 * session deletion.
 */
export type InstructionEntryGuard = () => Promise<void> | void;

export function instructionEntriesKey(channel: string) {
  return recordPrefix + channel;
}

export function createInstructionEntryStore(storage: StorageProvider) {
  const locked = <T>(channel: string, work: () => Promise<T>) =>
    navigator.locks.request(instructionEntriesKey(channel), work);
  const read = async (channel: string) =>
    parseRecord(await storage.get(instructionEntriesKey(channel)));
  const write = async (
    channel: string,
    entries: readonly StoredInstructionEntry[],
  ) => {
    if (entries.length) {
      await storage.set(
        instructionEntriesKey(channel),
        serializeRecord(entries),
      );
    } else await storage.delete(instructionEntriesKey(channel));
  };

  return {
    /** Current entries with stored policy metadata. */
    snapshot: read,

    /** `session.instructions.entry.list`: entries that may flow to the ceiling. */
    async list(
      channel: string,
      ceiling: ClassificationLevel,
    ): Promise<InstructionEntry[]> {
      return visible(await read(channel), ceiling).map(({ key, value }) => ({
        key,
        value,
      }));
    },

    /** `session.instructions.entry.put`: attach or replace one entry. */
    async put(
      channel: string,
      input: InstructionEntryPut,
      guard?: InstructionEntryGuard,
    ): Promise<void> {
      const key = checkInstructionEntryKey(input.key);
      const value = checkInstructionEntryValue(input.value);
      await locked(channel, async () => {
        await guard?.();
        const entries = await read(channel);
        const existing = entries.find((entry) => entry.key === key);
        // An unchanged value keeps its identity so no update is announced.
        if (
          existing && existing.classification === input.classification &&
          existing.provenance === (input.provenance ?? "owner") &&
          JSON.stringify(existing.value) === JSON.stringify(value)
        ) return;
        const next = entries.filter((entry) => entry.key !== key);
        next.push({
          key,
          value,
          classification: input.classification,
          provenance: input.provenance ?? "owner",
          updatedAt: new Date().toISOString(),
        });
        if (next.length > maxInstructionEntries) {
          throw new InstructionEntryError(
            "limit",
            `A session can hold up to ${maxInstructionEntries} instruction entries.`,
          );
        }
        const total = next.reduce(
          (sum, entry) => sum + valueBytes(entry.value),
          0,
        );
        if (total > maxInstructionEntriesTotalBytes) {
          throw new InstructionEntryError(
            "limit",
            `The session's instruction entries would exceed ${maxInstructionEntriesTotalBytes} bytes.`,
          );
        }
        await write(channel, next);
      });
    },

    /** `session.instructions.entry.remove`: remove one entry; absent keys are a no-op. */
    async remove(
      channel: string,
      input: unknown,
      guard?: InstructionEntryGuard,
    ): Promise<boolean> {
      const key = checkInstructionEntryKey(input);
      return await locked(channel, async () => {
        await guard?.();
        const entries = await read(channel);
        const next = entries.filter((entry) => entry.key !== key);
        if (next.length === entries.length) return false;
        await write(channel, next);
        return true;
      });
    },

    /**
     * Fork inheritance: the child adopts the parent's newest values that may
     * flow to the child's classification.
     */
    async copy(
      from: string,
      to: string,
      ceiling: ClassificationLevel,
    ): Promise<number> {
      const entries = visible(
        await locked(from, () => read(from)),
        ceiling,
      );
      await locked(to, () => write(to, entries));
      return entries.length;
    },

    /** Deletes every entry for a removed or abandoned session. */
    async purge(channel: string): Promise<void> {
      await locked(channel, () => storage.delete(instructionEntriesKey(channel)));
    },
  };
}

export type InstructionEntryStore = ReturnType<
  typeof createInstructionEntryStore
>;
