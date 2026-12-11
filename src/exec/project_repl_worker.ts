/** First-party entry bundled into the immutable jailed REPL worker asset. */
import { Host, Runtime, toBytes } from "psychoscript";
import {
  maximumProjectReplOutputBytes,
  maximumProjectReplSnapshotBytes,
} from "./project_repl_protocol.ts";

const { source, files, snapshot } = JSON.parse(
  await new Response(Deno.stdin.readable).text(),
) as {
  source: string;
  files: readonly (readonly [string, string])[];
  snapshot?: string;
};
const readable = new Map(files);
const runtime = Runtime.make({
  globals: () => ({
    read: Host.fn(([path]) => {
      if (typeof path !== "string" || !readable.has(path)) {
        throw Error("That checkout path was not declared.");
      }
      return readable.get(path)!;
    }),
  }),
  limits: { timeoutMs: 2_500, maxOutputBytes: maximumProjectReplOutputBytes },
});

try {
  const session = snapshot === undefined
    ? runtime.experimental.session()
    : await runtime.experimental.restore(Uint8Array.fromBase64(snapshot));
  const result = await session.eval(source);
  if (!result.ok) Deno.exit(2);
  const output = JSON.stringify(result.value ?? null);
  const encoder = new TextEncoder();
  if (encoder.encode(output).length > maximumProjectReplOutputBytes) {
    Deno.exit(2);
  }
  // Saving the idle session preserves top-level values and closures. Failed
  // cells never return partially mutated state and never replay prior cells.
  const saved = toBytes(
    await session.save({ maxBytes: maximumProjectReplSnapshotBytes }),
  );
  if (saved.length > maximumProjectReplSnapshotBytes) Deno.exit(2);
  const reply = encoder.encode(
    JSON.stringify({ output, snapshot: saved.toBase64() }),
  );
  for (let offset = 0; offset < reply.length;) {
    offset += await Deno.stdout.write(reply.subarray(offset));
  }
} catch {
  Deno.exit(2);
}
