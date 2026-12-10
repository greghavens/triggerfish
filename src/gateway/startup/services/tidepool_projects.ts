/**
 * Registers project operations with the Tidepool host.
 *
 * @module
 */

import { join } from "@std/path";
import { createLogger } from "../../../core/logger/mod.ts";
import {
  namedConversations,
  parseDisplayName,
} from "../../../core/named_records.ts";
import type { StorageProvider } from "../../../core/storage/provider.ts";
import type { MessageStore } from "../../../core/conversation/mod.ts";
import { validAttachmentName } from "../../../core/image/content.ts";
import { isGeneratedImage } from "../../../core/image/generated_image.ts";
import type { CanvasOutput } from "../../../tools/tidepool/canvas_protocol.ts";
import { loadCanvasWorkspace } from "../../../tools/tidepool/canvas_workspace.ts";
import type { A2UIHost } from "../../../tools/tidepool/host/mod.ts";
import {
  type ProjectItem,
  type ProjectReference,
  TIDEPOOL_PROJECTS_PATH,
  type TidepoolProject,
} from "../../../tools/tidepool/project_protocol.ts";
import { loadChatPreviewSource } from "../../chat_history.ts";
import {
  namedConversationJailKey,
  namedConversationSessionId,
  readJailedConversationIds,
  readNamedConversationContext,
} from "../../named_conversation_turns.ts";
import { isValidSessionId } from "../tools/tool_infra_session.ts";

const prefix = "tidepool:project:";
const maxFileBytes = 50 * 1024 * 1024;
const log = createLogger("tidepool-projects");

function json(value: unknown, status = 200) {
  return Response.json(value, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

function error(message: string, status = 400) {
  return json({ message }, status);
}

export function registerTidepoolProjects(
  host: A2UIHost,
  { storage, baseDir, ownerContextId, messages }: {
    storage: StorageProvider;
    baseDir: string;
    ownerContextId: () => string | undefined;
    messages: MessageStore;
  },
) {
  const records = namedConversations(baseDir);
  const visibleProject = (project: TidepoolProject, jailedIds: Set<string>) => ({
    ...project, items: project.items.filter(item => item.kind !== "chat" || !jailedIds.has(item.chatId)),
  });
  async function projectResponse(project: TidepoolProject) {
    return json(visibleProject(project, new Set(await readJailedConversationIds(storage))));
  }
  const outputKey = (projectId: string, id: string) =>
    "tidepool:project-output:" + projectId + ":" + id;
  const fileDir = (projectId: string) =>
    join(baseDir, "project-files", projectId);
  async function load(key: string): Promise<TidepoolProject | null> {
    const raw = await storage.get(key);
    return raw === null ? null : JSON.parse(raw) as TidepoolProject;
  }

  async function addReference(project: TidepoolProject, request: Request) {
    const input = await request.json().catch(() => null);
    const { kind, chatId, outputId, messageId } = input ?? {};
    if (
      typeof chatId !== "string" ||
      (chatId !== "owner" && !isValidSessionId(chatId))
    ) {
      return error("Choose a chat.");
    }
    const record = chatId === "owner" ? undefined : records.read(chatId);
    if (chatId !== "owner" && (!record || record.deleted || await storage.get(namedConversationJailKey(chatId)) === "true")) {
      return error("This chat is unavailable.", 404);
    }
    if (kind === "chat") {
      if (
        !project.items.some((item) =>
          item.kind === "chat" && item.chatId === chatId
        )
      ) {
        project.items.push({
          kind,
          id: crypto.randomUUID(),
          chatId,
          label: record?.name ?? "Owner chat",
        });
        await storage.set(prefix + project.id, JSON.stringify(project));
      }
      return projectResponse(project);
    }
    const contextId = chatId === "owner"
      ? ownerContextId()
      : (await readNamedConversationContext(storage, chatId)).contextId;
    if (!contextId) return error("This chat is unavailable.", 404);
    let output: CanvasOutput | undefined;
    let reference: ProjectReference;
    if (
      kind === "canvas" && typeof outputId === "string" &&
      isValidSessionId(outputId)
    ) {
      if (
        project.items.some((item) =>
          item.kind === "canvas" && item.chatId === chatId &&
          item.outputId === outputId
        )
      ) return projectResponse(project);
      const saved = chatId === "owner"
        ? host.ownerCanvasSnapshot?.(contextId) ?? null
        : await storage.get("tidepool:canvas:" + contextId);
      output = loadCanvasWorkspace(saved).active.find((item) =>
        item.message.id === outputId
      )?.message;
      reference = { kind, chatId, outputId };
    } else if (
      kind === "image" && typeof messageId === "string" &&
      isValidSessionId(messageId)
    ) {
      if (
        project.items.some((item) =>
          item.kind === "image" && item.chatId === chatId &&
          item.messageId === messageId
        )
      ) return projectResponse(project);
      const sessionId = chatId === "owner"
        ? contextId
        : namedConversationSessionId(contextId);
      const source = await loadChatPreviewSource(
        messages,
        sessionId,
        messageId,
        0,
      );
      if (isGeneratedImage(source)) {
        output = {
          type: "canvas_render_file",
          id: messageId,
          label: "Generated image",
          filename: "generated-image." +
            source.media_type.slice("image/".length),
          mime: source.media_type,
          data: source.data,
        };
      }
      reference = { kind, chatId, messageId };
    } else return error("Choose a chat output.");
    if (!output) return error("This output is unavailable.", 404);

    const id = crypto.randomUUID();
    await storage.set(outputKey(project.id, id), JSON.stringify(output));
    try {
      project.items.push({ ...reference, id, label: output.label });
      await storage.set(prefix + project.id, JSON.stringify(project));
    } catch (err) {
      await storage.delete(outputKey(project.id, id));
      throw err;
    }
    return projectResponse(project);
  }

  async function upload(
    project: TidepoolProject,
    request: Request,
    name: string | null,
  ) {
    if (!request.body || !validAttachmentName(name)) {
      return error("Choose a file with a valid name.");
    }
    if (Number(request.headers.get("content-length")) > maxFileBytes) {
      return error("Choose a file of at most 50 MiB.", 413);
    }
    const id = crypto.randomUUID();
    const directory = fileDir(project.id);
    const path = join(directory, id);
    await Deno.mkdir(directory, { recursive: true, mode: 0o700 });
    const destination = await Deno.open(path, {
      write: true,
      createNew: true,
      mode: 0o600,
    });
    let bytes = 0;
    try {
      await request.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            bytes += chunk.byteLength;
            if (bytes > maxFileBytes) {
              throw new RangeError("Project file size limit.");
            }
            controller.enqueue(chunk);
          },
        }),
      ).pipeTo(destination.writable);
      project.items.push({ kind: "file", id, label: name, bytes });
      await storage.set(prefix + project.id, JSON.stringify(project));
    } catch (err) {
      await Deno.remove(path).catch(() => {});
      if (err instanceof RangeError) {
        return error("Choose a file of at most 50 MiB.", 413);
      }
      throw err;
    }
    return projectResponse(project);
  }

  async function getItem(project: TidepoolProject, item: ProjectItem) {
    if (item.kind === "canvas" || item.kind === "image") {
      const output = await storage.get(outputKey(project.id, item.id));
      return output
        ? json(JSON.parse(output))
        : error("This output is unavailable.", 404);
    }
    if (item.kind === "file") {
      try {
        const file = await Deno.open(join(fileDir(project.id), item.id));
        return new Response(file.readable, {
          headers: {
            "content-type": "application/octet-stream",
            "content-disposition": "attachment",
            "x-content-type-options": "nosniff",
            "cache-control": "no-store",
          },
        });
      } catch (err) {
        if (!(err instanceof Deno.errors.NotFound)) throw err;
      }
    }
    return error("This project item is unavailable.", 404);
  }

  async function handle(request: Request) {
    const url = new URL(request.url);
    const route = url.pathname.slice(TIDEPOOL_PROJECTS_PATH.length);
    if (!route && request.method === "GET") {
      const projects = await Promise.all(
        (await storage.list(prefix)).map(load),
      );
      const jailedIds = new Set(await readJailedConversationIds(storage));
      return json(projects.filter(project => project !== undefined && project !== null)
        .map(project => visibleProject(project, jailedIds)));
    }
    if (!route && request.method === "POST") {
      const input = await request.json().catch(() => null);
      const name = parseDisplayName(input?.name);
      if (!name) {
        return error("Enter a project name of at most 200 characters.");
      }
      const project = { id: crypto.randomUUID(), name, items: [] };
      await storage.set(prefix + project.id, JSON.stringify(project));
      return json(project, 201);
    }
    const [empty, id, collection, itemId, extra] = route.split("/");
    if (empty !== "" || !id || !isValidSessionId(id) || extra !== undefined) {
      return error("This project is unavailable.", 404);
    }
    const key = prefix + id;
    if (
      request.method === "GET" && collection === "items" && itemId &&
      isValidSessionId(itemId)
    ) {
      const project = await load(key);
      const item = project?.items.find((entry) => entry.id === itemId);
      return project && item
        ? getItem(project, item)
        : error("This project item is unavailable.", 404);
    }
    if (
      request.method === "POST" && !itemId &&
      (collection === "items" || collection === "files")
    ) {
      return navigator.locks.request(key, async () => {
        const project = await load(key);
        if (!project) return error("This project is unavailable.", 404);
        return collection === "items"
          ? addReference(project, request)
          : upload(project, request, url.searchParams.get("name"));
      });
    }
    return error("This project is unavailable.", 404);
  }

  host.registerProjectHandler?.(async (request) => {
    try {
      return await handle(request);
    } catch (err) {
      log.error("Tidepool project request failed", { error: err });
      return error("The project request could not be completed.", 500);
    }
  });
}
