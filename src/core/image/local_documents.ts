/**
 * Transcribes audio attachments with the local decoder.
 *
 * @module
 */

import { join } from "@std/path";
import { resolveBaseDir } from "../../cli/config/paths.ts";
import type { FileContentBlock } from "./content.ts";

const transcribeScript = `import io, sys, os
from faster_whisper import WhisperModel
model=WhisperModel(os.getenv("TRIGGERFISH_WHISPER_MODEL","base.en"),device="cpu",compute_type="int8",cpu_threads=4,local_files_only=True)
segments,info=model.transcribe(io.BytesIO(sys.stdin.buffer.read()),beam_size=2)
for segment in segments:
 print("[%02d:%02d] %s"%(int(segment.start//60),int(segment.start%60),segment.text.strip()))
`;

/** Feed the recording directly to the local decoder, including for jailed chats. */
export async function transcribeAttachment(
  file: FileContentBlock,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  const audio = Uint8Array.fromBase64(file.data);
  const privatePython = join(
    resolveBaseDir(),
    "voice",
    Deno.build.os === "windows" ? "Scripts/python.exe" : "bin/python",
  );
  const python = await Deno.stat(privatePython).then(
    () => privatePython,
    () => "python3",
  );
  const decoderEnv: Record<string, string> = { HF_HUB_OFFLINE: "1" };
  // Local model storage and Windows runtime discovery are the only inherited settings.
  for (
    const key of [
      "HOME",
      "USERPROFILE",
      "SystemRoot",
      "WINDIR",
      "PATH",
      "HF_HOME",
      "TRIGGERFISH_WHISPER_MODEL",
    ]
  ) {
    const value = Deno.env.get(key);
    if (value) decoderEnv[key] = value;
  }
  const timeout = AbortSignal.timeout(180_000);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  stop.throwIfAborted();
  const child = new Deno.Command(python, {
    args: ["-I", "-B", "-c", transcribeScript],
    stdin: "piped",
    stdout: "piped",
    stderr: "null",
    clearEnv: true,
    env: decoderEnv,
  }).spawn();
  const kill = () => {
    try {
      child.kill("SIGKILL");
    } catch { /* Already exited. */ }
  };
  stop.addEventListener("abort", kill, { once: true });
  const writer = child.stdin.getWriter();
  const [output, input] = await Promise.allSettled([
    child.output(),
    (async () => {
      try {
        await writer.write(audio);
      } finally {
        await writer.close();
      }
    })(),
  ]);
  stop.removeEventListener("abort", kill);
  stop.throwIfAborted();
  if (output.status === "rejected") throw output.reason;
  if (input.status === "rejected") throw input.reason;
  const result = output.value;
  if (!result.success) throw Error("Local speech recognition unavailable.");
  return new TextDecoder().decode(result.stdout).trim();
}
