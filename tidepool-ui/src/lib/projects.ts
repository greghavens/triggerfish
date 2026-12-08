import {
  type ProjectItem,
  type ProjectReference,
  TIDEPOOL_PROJECTS_PATH,
  type TidepoolProject,
} from "../../../src/tools/tidepool/project_protocol.ts";
import type { CanvasOutput } from "../../../src/tools/tidepool/canvas_protocol.ts";
import { tidepoolSessionKey } from "./stores/websocket.svelte.js";

async function projectRequest(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  const key = tidepoolSessionKey();
  if (key) headers.set("authorization", "Bearer " + key);
  const response = await fetch(TIDEPOOL_PROJECTS_PATH + path, {
    ...init, headers, redirect: "error",
  });
  if (!response.ok) {
    const result = await response.json().catch(() => null);
    throw new Error(result?.message ?? "Could not connect to Projects.");
  }
  return response;
}

async function post(path: string, value: unknown): Promise<TidepoolProject> {
  const response = await projectRequest(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(value),
  });
  return response.json();
}

export async function listProjects(): Promise<TidepoolProject[]> {
  const result = await projectRequest("");
  return (await result.json() as TidepoolProject[]).sort((a, b) => a.name.localeCompare(b.name));
}

export function createProject(name: string) {
  return post("", { name });
}

export function addProjectReference(projectId: string, reference: ProjectReference) {
  return post(`/${projectId}/items`, reference);
}

export async function addProjectFile(projectId: string, file: File): Promise<TidepoolProject> {
  const query = new URLSearchParams({ name: file.name });
  const result = await projectRequest(`/${projectId}/files?${query}`, { method: "POST", body: file });
  return result.json();
}

export async function readProjectOutput(projectId: string, itemId: string): Promise<CanvasOutput> {
  const result = await projectRequest(`/${projectId}/items/${itemId}`);
  return result.json();
}

export async function downloadProjectFile(projectId: string, item: ProjectItem) {
  const result = await projectRequest(`/${projectId}/items/${item.id}`);
  const url = URL.createObjectURL(await result.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = item.label;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
