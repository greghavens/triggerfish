import { isAbsolute, join, relative, resolve } from "@std/path";
import type { Result } from "../../core/types/classification.ts";
import { MAX_CANVAS_MESH_BYTES } from "./canvas_protocol.ts";

export function createCanvasStlStore(directory: string) {
  return {
    async save(
      workspace: string | null | undefined,
      filename: string,
    ): Promise<Result<string, string>> {
      if (!workspace) {
        return { ok: false, error: "Workspace STL rendering is unavailable." };
      }
      const sourcePath = resolve(workspace, filename);
      const id = crypto.randomUUID();
      const targetPath = join(directory, id);
      let created = false;
      try {
        const root = await Deno.realPath(workspace);
        const path = await Deno.realPath(sourcePath);
        const within = relative(root, path);
        if (
          !path.toLowerCase().endsWith(".stl") ||
          !within || isAbsolute(within) || within.split(/[/\\]/, 1)[0] === ".."
        ) {
          return { ok: false, error: "Choose an STL in the active workspace." };
        }
        const expected = await Deno.lstat(path);
        if (!expected.isFile || (expected.nlink ?? 1) !== 1) {
          return { ok: false, error: "Choose an STL file." };
        }
        if (expected.size === 0 || expected.size > MAX_CANVAS_MESH_BYTES) {
          return {
            ok: false,
            error: "Choose a nonempty STL of at most 20 MiB.",
          };
        }
        using source = await Deno.open(path);
        const actual = await source.stat();
        if (
          !actual.isFile || (actual.nlink ?? 1) !== 1 ||
          actual.dev !== expected.dev ||
          actual.ino !== expected.ino || await Deno.realPath(path) !== path
        ) {
          return {
            ok: false,
            error: "The workspace STL changed while opening.",
          };
        }
        await Deno.mkdir(directory, { recursive: true, mode: 0o700 });
        const target = await Deno.open(targetPath, {
          write: true,
          createNew: true,
          mode: 0o600,
        });
        created = true;
        let remaining = MAX_CANVAS_MESH_BYTES;
        await source.readable.pipeThrough(
          new TransformStream({
            transform(chunk, controller) {
              remaining -= chunk.byteLength;
              if (remaining < 0) throw new Error("STL size limit exceeded.");
              controller.enqueue(chunk);
            },
          }),
        ).pipeTo(target.writable);
        if (remaining === MAX_CANVAS_MESH_BYTES) throw new Error("Empty STL.");
        return { ok: true, value: id };
      } catch {
        if (created) await Deno.remove(targetPath).catch(() => {});
        return {
          ok: false,
          error: "Could not save the workspace STL to Canvas.",
        };
      }
    },
    async serve(id: string): Promise<Response> {
      if (/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) {
        try {
          const file = await Deno.open(join(directory, id));
          return new Response(file.readable, {
            headers: {
              "content-type": "model/stl",
              "cache-control": "no-store",
              "x-content-type-options": "nosniff",
            },
          });
        } catch {
          // An unknown or missing snapshot is unavailable.
        }
      }
      return new Response(null, { status: 404 });
    },
  };
}
