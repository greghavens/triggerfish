/**
 * Minimal terminal clipboard writer using OSC 52.
 *
 * The copied text is reduced to printable characters (newlines and tabs are
 * kept) and base64 encoded, so no byte of the source text can reach the
 * terminal as a control or escape sequence. Writing is refused unless both
 * input and output are interactive terminals, and never spawns a process or
 * shell.
 */

/** Largest UTF-8 payload, before base64, sent in one clipboard write. */
export const MAX_CLIPBOARD_TEXT_BYTES = 64 * 1024;

/** The terminal output stream the sequence is written to. */
export interface ClipboardOutput {
  isTerminal(): boolean;
  writeSync(bytes: Uint8Array): number;
}

export interface TerminalClipboardDeps {
  readonly output?: ClipboardOutput;
  readonly input?: { isTerminal(): boolean };
  readonly env?: (name: string) => string | undefined;
}

export type ClipboardWriteResult =
  | { readonly ok: true; readonly characters: number }
  | { readonly ok: false; readonly reason: string };

export interface TerminalClipboard {
  write(text: string): ClipboardWriteResult;
}

/** Drop C0, DEL and C1 controls except newline and tab; normalize CRLF. */
export function clipboardText(text: string): string {
  return Array.from(text.replace(/\r\n?/g, "\n")).filter((ch) => {
    const n = ch.codePointAt(0)!;
    return ch === "\n" || ch === "\t" || (n >= 32 && (n < 127 || n > 159));
  }).join("");
}

/** The OSC 52 clipboard sequence for already-encoded UTF-8 bytes. */
export function osc52Sequence(bytes: Uint8Array): string {
  return "\x1b]52;c;" + bytes.toBase64() + "\x1b\\";
}

function readEnv(name: string): string | undefined {
  try {
    return Deno.env.get(name);
  } catch {
    return undefined;
  }
}

export function createTerminalClipboard(
  deps: TerminalClipboardDeps = {},
): TerminalClipboard {
  return {
    write(text: string): ClipboardWriteResult {
      const output = deps.output ?? Deno.stdout;
      const input = deps.input ?? Deno.stdin;
      const env = deps.env ?? readEnv;
      let interactive = false;
      try {
        interactive = output.isTerminal() && input.isTerminal();
      } catch {
        interactive = false;
      }
      if (!interactive || env("TERM") === "dumb") {
        return {
          ok: false,
          reason: "Copying needs an interactive terminal.",
        };
      }
      const clean = clipboardText(text);
      if (!clean.trim()) {
        return { ok: false, reason: "There is no text to copy." };
      }
      const bytes = new TextEncoder().encode(clean);
      if (bytes.length > MAX_CLIPBOARD_TEXT_BYTES) {
        return {
          ok: false,
          reason: "The text is too large to copy through the terminal (limit " +
            MAX_CLIPBOARD_TEXT_BYTES + " bytes).",
        };
      }
      const sequence = new TextEncoder().encode(osc52Sequence(bytes));
      try {
        let written = 0;
        while (written < sequence.length) {
          const count = output.writeSync(sequence.subarray(written));
          if (count <= 0) throw Error("short write");
          written += count;
        }
      } catch {
        return { ok: false, reason: "The terminal clipboard could not be written." };
      }
      return { ok: true, characters: Array.from(clean).length };
    },
  };
}
