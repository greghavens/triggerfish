/**
 * Bounded raw PTY scrollback and its VT screen, both updated from the same bytes.
 * @module
 */

import headless from "@xterm/headless";
import {
  scrollbackLimit,
  TerminalRequestError,
} from "./terminal_parameters.ts";

export class TerminalOutput {
  readonly #bytes = new Uint8Array(scrollbackLimit);
  readonly #screen: InstanceType<typeof headless.Terminal>;
  total = 0;

  constructor(rows: number, cols: number, scrollback = 0) {
    this.#screen = new headless.Terminal({
      rows,
      cols,
      scrollback,
      allowProposedApi: true,
      logLevel: "off",
    });
  }

  resize(rows: number, cols: number) {
    this.#screen.resize(cols, rows);
  }

  async append(chunk: Uint8Array) {
    await new Promise<void>((resolve) => this.#screen.write(chunk, resolve));
    const previous = this.total;
    this.total += chunk.length;
    const keep = chunk.subarray(Math.max(0, chunk.length - scrollbackLimit));
    const start = (previous + chunk.length - keep.length) % scrollbackLimit;
    const first = Math.min(keep.length, scrollbackLimit - start);
    this.#bytes.set(keep.subarray(0, first), start);
    this.#bytes.set(keep.subarray(first), 0);
  }

  #raw(from: number, size: number) {
    const out = new Uint8Array(size);
    const start = from % scrollbackLimit;
    const first = Math.min(size, scrollbackLimit - start);
    out.set(this.#bytes.subarray(start, start + first));
    out.set(this.#bytes.subarray(0, size - first), first);
    return out;
  }

  tail(limit: number, after = 0) {
    const size = Math.min(limit, this.total - after, scrollbackLimit);
    return new TextDecoder().decode(this.#raw(this.total - size, size));
  }

  read(since: number, maxLines: number, maxBytes: number, ended: boolean) {
    if (since > this.total) {
      throw new TerminalRequestError(
        "Terminal cursor is beyond the current output.",
      );
    }
    const base = Math.max(0, this.total - scrollbackLimit);
    let from = Math.max(base, since);
    if (from === base && since < base) {
      while (
        from < this.total &&
        (this.#bytes[from % scrollbackLimit] & 0xc0) === 0x80
      ) from++;
    }
    const data = this.#raw(from, Math.min(maxBytes, this.total - from));
    let end = data.length;
    let lines = 0;
    for (let i = 0; i < data.length; i++) {
      if (data[i] === 10 && ++lines === maxLines) {
        end = i + 1;
        break;
      }
    }
    // A byte cursor can split UTF-8. Leave an incomplete final character for the next page.
    if (end && (from + end < this.total || !ended)) {
      let lead = end - 1;
      while (lead > 0 && (data[lead] & 0xc0) === 0x80 && end - lead < 4) lead--;
      const byte = data[lead];
      const width = byte >= 0xf0 && byte <= 0xf4
        ? 4
        : byte >= 0xe0 && byte <= 0xef
        ? 3
        : byte >= 0xc2 && byte <= 0xdf
        ? 2
        : 1;
      if (end - lead < width) {
        if (!lead && from + width <= this.total) {
          throw new TerminalRequestError(
            "Increase max_bytes to fit the next UTF-8 character.",
          );
        }
        end = lead;
      }
    }
    return {
      output: new TextDecoder().decode(data.subarray(0, end)),
      cursor: from + end,
      omitted: since < base,
    };
  }

  screen(rows = this.#screen.rows) {
    const buffer = this.#screen.buffer.active;
    const end = buffer.baseY + this.#screen.rows;
    const start = Math.max(0, end - rows);
    const lines = Array.from(
      { length: end - start },
      (_, row) => buffer.getLine(start + row)?.translateToString(true) ?? "",
    );
    return {
      screen: lines.join("\n"),
      rows: this.#screen.rows,
      cols: this.#screen.cols,
      cursor: { row: buffer.cursorY, col: buffer.cursorX },
    };
  }

  dispose() {
    this.#screen.dispose();
  }
}
