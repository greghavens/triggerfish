/** Authorize and enumerate conversations from all visible Code checkouts. @module */

import { join } from "@std/path";
import {
  codingNamePattern,
  type CodingProjectConfig,
} from "../core/coding_config.ts";
import type { MessageStore } from "../core/conversation/mod.ts";
import { redactCredentialText } from "../core/logger/redactor.ts";
import type { StorageProvider } from "../core/storage/provider.ts";
import { type ClassificationLevel, parseClassification } from "../core/types/classification.ts";
import type { CodeRepositories } from "./code_repositories.ts";
import { codingWorkspaceBase } from "./code_repositories.ts";
import { parseSessionPageRequest, sessionPage } from "./project_session_page.ts";
import { compactSidebarTimeline, publishedProjectSession, readProjectSessionCatalogEntry, readProjectSessionCatalogRecord } from "./project_transcripts.ts";

const pointerPrefix = "session-id:coding:";
const sessionId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

interface CodeCatalogOptions {
  readonly baseDir: string;
  readonly projects: Readonly<Record<string, CodingProjectConfig>>;
  readonly repositories?: CodeRepositories;
  readonly storage: StorageProvider;
  readonly messages: MessageStore;
  readonly access: {
    readonly checked: () => void;
    readonly signal?: AbortSignal;
  };
}

interface CodeSidebarOptions extends CodeCatalogOptions {
  readonly classification?: string;
  readonly onlySessions?: ReadonlySet<string>;
  readonly available?: (project: string, worktree: string) => boolean;
  readonly reuseRepositoryAuthority?: boolean;
  readonly includeTimeline?: boolean;
  readonly modelStatus?: (
    scope: { project: string; worktree: string; session: string; classification: ClassificationLevel },
  ) => Promise<{ provider: string; model: string; taint: ClassificationLevel } | undefined>;
}

interface CodeSearchOptions extends CodeCatalogOptions {
  readonly classification?: never;
  readonly onlySessions?: never;
  readonly request: Readonly<Record<string, unknown>>;
  readonly available: (project: string, worktree: string) => boolean;
}

export async function listCodeSidebarSessions(options: CodeSidebarOptions) {
  const { projects, repositories, storage, messages, access, available = () => true } = options;
  type Scope = { project: string; worktree: string; sessions: Map<string, Set<string>> };
  const scopes = new Map<string, Scope>();
  for (const pointer of await storage.list(pointerPrefix)) {
    const [project, worktree, classification, session, extra] = pointer.slice(
      pointerPrefix.length,
    ).split(":");
    if (
      extra !== undefined || !codingNamePattern.test(project ?? "") ||
      !codingNamePattern.test(worktree ?? "") || !classification || !sessionId.test(session ?? "") ||
      !available(project, worktree) ||
      (options.classification !== undefined &&
        classification !== options.classification) ||
      (options.onlySessions !== undefined && !options.onlySessions.has(session))
    ) continue;
    const key = project + ":" + worktree;
    const entry = scopes.get(key) ?? { project, worktree, sessions: new Map() };
    const matches = entry.sessions.get(classification) ?? new Set<string>();
    matches.add(session);
    entry.sessions.set(classification, matches);
    scopes.set(key, entry);
  }
  const root = await codingWorkspaceBase(options.baseDir);
  const sessions: {
    project: string;
    worktree: string;
    repository: string;
    classification:
      | CodingProjectConfig["classification"]
      | "CONFIDENTIAL"
      | "RESTRICTED";
    session: string;
    title: string;
    updatedAt: string | null;
    timeline?: NonNullable<Awaited<ReturnType<typeof readProjectSessionCatalogRecord>>>["timeline"];
    modelStatus?: { provider: string; model: string; taint: ClassificationLevel };
  }[] = [];
  const authorize = options.reuseRepositoryAuthority
    ? repositories?.catalogAuthorization?.(access)
    : undefined;
  // The release pass uses fresh GitHub grants, shared only across sibling checkouts in this catalog.
  const recheck = options.includeTimeline && options.reuseRepositoryAuthority
    ? repositories?.catalogAuthorization?.(access)
    : undefined;
  const readScope = async ({ project, worktree, sessions: candidates }: Scope) => {
    access.checked();
    if (!available(project, worktree)) return;
    const configured = Object.hasOwn(projects, project)
      ? projects[project]
      : undefined;
    const authorized = configured
      ? undefined
      : await (authorize
        ? authorize(project, worktree)
        : repositories?.authorize(project, worktree, access))?.catch(() => undefined);
    const classification = configured?.classification ??
      authorized?.classification;
    if (
      !classification ||
      (options.classification !== undefined &&
        classification !== options.classification)
    ) return;
    const repo = join(
      root,
      project,
      worktree,
      classification.toLowerCase(),
      "repo",
    );
    if (await Deno.realPath(repo).catch(() => undefined) !== repo || !available(project, worktree)) return;
    const pendingRows = [];
    const prefix = `coding:${project}:${worktree}:${classification}:`;
    for (const id of candidates.get(classification) ?? []) {
      const record = await readProjectSessionCatalogRecord(storage, messages, prefix, classification, id, options.includeTimeline);
      access.checked();
      if (!record || record.details.archived || !available(project, worktree)) continue;
      const item = record.details;
      const modelStatus = await options.modelStatus?.({ project, worktree, session: item.id, classification })
        .catch(() => undefined);
      access.checked();
      pendingRows.push({ binding: record.binding, row: {
        project,
        worktree,
        repository: authorized?.repository ?? project,
        classification,
        session: item.id,
        title: item.title,
        updatedAt: item.updatedAt,
        ...(record.timeline && { timeline: record.timeline }),
        ...(modelStatus && { modelStatus }),
      } });
    }
    if (options.includeTimeline && pendingRows.length && authorized) {
      const fresh = await (recheck ? recheck(project, worktree) : repositories?.authorize(project, worktree, access))
        ?.catch(() => undefined);
      if (!fresh || fresh.classification !== classification || fresh.repositoryId !== authorized.repositoryId ||
        fresh.repository !== authorized.repository || fresh.origin !== authorized.origin) return;
    }
    for (const { row, binding } of pendingRows) {
      if (options.includeTimeline && await publishedProjectSession(storage, "session-id:" + prefix + row.session) !== binding) continue;
      access.checked();
      sessions.push(row);
    }
  };
  const pending = [...scopes.values()];
  const batchSize = options.reuseRepositoryAuthority ? 4 : 1;
  for (let start = 0; start < pending.length; start += batchSize) {
    await Promise.all(pending.slice(start, start + batchSize).map(readScope));
  }
  access.checked();
  sessions.sort((a, b) =>
    (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") ||
    a.project.localeCompare(b.project) ||
    a.worktree.localeCompare(b.worktree) ||
    a.session.localeCompare(b.session)
  );
  const visible = sessions.filter(({ project, worktree }) => available(project, worktree));
  // Spend the extended preview budget on the most recent sessions. Every other row still has its latest turn.
  let remainingBytes = 256 * 1024;
  const encoder = new TextEncoder();
  for (const row of visible) {
    if (!row.timeline) continue;
    const bytes = encoder.encode(JSON.stringify(row.timeline)).length;
    if (bytes <= remainingBytes) remainingBytes -= bytes;
    else row.timeline = compactSidebarTimeline(row.timeline, 80);
  }
  return { sessions: visible };
}

/** Search authorized GitHub checkouts as one location-qualified session catalog. */
export async function searchCodeSidebarSessions(options: CodeSearchOptions) {
  const { repositories, projects, storage, messages, access, request, available } = options;
  const project = request.project;
  if ((project !== undefined && (typeof project !== "string" || !codingNamePattern.test(project))) ||
    request.worktree !== undefined || request.classification !== undefined || request.onlySessions !== undefined ||
    request.includeArchived !== undefined && typeof request.includeArchived !== "boolean") {
    throw new Error("Choose an authorized repository for Code session search.");
  }
  const scope = "code-global-catalog:" + (project ?? "");
  const page = await parseSessionPageRequest(scope, request);
  const query = page.filter.search?.toLowerCase() ?? "";
  const exact = sessionId.test(query);
  const matches = (archived: boolean, title: string, repository: string) =>
    (page.filter.archived === undefined || page.filter.archived === archived) &&
    (!query || exact || (title + " " + repository).toLowerCase().includes(query));
  const root = await codingWorkspaceBase(options.baseDir);
  const scopes = new Map<string, { project: string; worktree: string; sessions: Set<string> }>();
  for (const pointer of await storage.list(project === undefined ? pointerPrefix : pointerPrefix + project + ":")) {
    const [project, worktree, classification, id, extra] = pointer.slice(pointerPrefix.length).split(":");
    if (extra !== undefined || !codingNamePattern.test(project ?? "") || !codingNamePattern.test(worktree ?? "") ||
      !parseClassification(classification).ok || !sessionId.test(id ?? "") ||
      exact && id.toLowerCase() !== query || Object.hasOwn(projects, project)) continue;
    const key = project + ":" + worktree + ":" + classification;
    const entry = scopes.get(key) ?? { project, worktree, sessions: new Set<string>() };
    entry.sessions.add(id);
    scopes.set(key, entry);
  }
  const authorize = async (project: string, worktree: string) => {
    access.checked();
    if (!available(project, worktree)) return;
    const result = await repositories?.authorize(project, worktree, access).catch(() => undefined);
    if (!result || !available(project, worktree)) return;
    const repo = join(root, project, worktree, result.classification.toLowerCase(), "repo");
    if (await Deno.realPath(repo).catch(() => undefined) !== repo) return;
    const info = await Deno.lstat(repo).catch(() => undefined);
    if (!info?.isDirectory || info.isSymlink) return;
    access.checked();
    return { ...result, checkout: JSON.stringify([repo, info.dev, info.ino]) };
  };
  const rows = [];
  for (const [location, { project, worktree, sessions }] of scopes) {
    const authority = await authorize(project, worktree);
    if (!authority || location !== project + ":" + worktree + ":" + authority.classification) continue;
    const { classification, repository, repositoryId, origin, checkout } = authority;
    const channelPrefix = "coding:" + location + ":";
    for (const id of sessions) {
      access.checked();
      const entry = await readProjectSessionCatalogEntry(storage, messages, channelPrefix, classification, id);
      if (!entry) continue;
      const title = redactCredentialText(entry.title);
      if (!matches(entry.archived, title, repository)) continue;
      rows.push({
        id, location, channelPrefix, project, worktree, classification, repository, repositoryId, origin, checkout,
        title, updatedAt: entry.updatedAt, archived: entry.archived,
      });
    }
  }
  const confirmed = new Map<string, Awaited<ReturnType<typeof authorize>>>();
  const inspected = new Set<string>();
  let candidates = rows;
  // Each extra pass either refreshes or removes at least one candidate.
  for (let pass = 0; pass <= 2 * rows.length; pass++) {
    const selected = await sessionPage(scope, candidates, page);
    const rejected = new Set<typeof rows[number]>();
    const updates = new Map<typeof rows[number], typeof rows[number]>();
    for (const row of selected.rows) {
      if (!confirmed.has(row.location)) confirmed.set(row.location, await authorize(row.project, row.worktree));
      const authority = confirmed.get(row.location);
      if (!authority || authority.repositoryId !== row.repositoryId || authority.origin !== row.origin ||
        authority.repository !== row.repository || authority.checkout !== row.checkout ||
        authority.classification !== row.classification) {
        for (const candidate of candidates) {
          if (candidate.location === row.location) rejected.add(candidate);
        }
        continue;
      }
      // Each candidate gets at most one refreshed sort key per response.
      // Re-page that snapshot so a still-matching update stays in the results.
      const key = row.channelPrefix + row.id;
      if (inspected.has(key)) continue;
      inspected.add(key);
      const latest = await readProjectSessionCatalogEntry(
        storage, messages, row.channelPrefix, row.classification, row.id,
      );
      if (!latest) {
        rejected.add(row);
        continue;
      }
      const title = redactCredentialText(latest.title);
      if (!matches(latest.archived, title, row.repository)) {
        rejected.add(row);
      } else if (latest.updatedAt !== row.updatedAt || title !== row.title || latest.archived !== row.archived) {
        updates.set(row, { ...row, title, updatedAt: latest.updatedAt, archived: latest.archived });
      }
    }
    access.checked();
    for (const row of candidates) if (!available(row.project, row.worktree)) rejected.add(row);
    if (!rejected.size && !updates.size) {
      return {
        sessions: selected.rows.map(({ project, worktree, classification, repository, id, title, updatedAt, archived }) =>
          ({ project, worktree, classification, repository, session: id, title, updatedAt, archived })
        ),
        cursor: selected.cursor,
      };
    }
    candidates = candidates.filter((row) => !rejected.has(row)).map((row) => updates.get(row) ?? row);
  }
  throw new Error("The Code session catalog changed while loading.");
}
