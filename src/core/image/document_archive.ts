/**
 * Inspects archive entries while reading document attachments.
 *
 * @module
 */

import { Inflate } from "fflate";

/** Check actual deflated sizes before an Office converter allocates its archive in memory. */
export function checkDocumentArchive(data: Uint8Array) {
  if (data[0] !== 0x50 || data[1] !== 0x4b) return;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const u16 = (n: number) => view.getUint16(n, true);
  const u32 = (n: number) => view.getUint32(n, true);
  const invalid = () => Error("Invalid or oversized document archive.");
  let end = data.length - 22;
  while (
    end >= Math.max(0, data.length - 65557) &&
    (u32(end) !== 0x06054b50 || end + 22 + u16(end + 20) !== data.length)
  ) end--;
  if (end < Math.max(0, data.length - 65557) || u16(end + 4) || u16(end + 6)) {
    throw invalid();
  }
  let entry = u32(end + 16), expanded = 0;
  const count = u16(end + 10);
  if (count > 2000 || u16(end + 8) !== count || entry + u32(end + 12) !== end) {
    throw invalid();
  }
  for (let i = 0; i < count; i++) {
    if (entry + 46 > end || u32(entry) !== 0x02014b50 || u16(entry + 8) & 1) {
      throw invalid();
    }
    const method = u16(entry + 10),
      compressed = u32(entry + 20),
      expected = u32(entry + 24);
    const local = u32(entry + 42);
    if (
      expected > 32 * 1024 * 1024 || expanded + expected > 64 * 1024 * 1024 ||
      u32(local) !== 0x04034b50 || u16(local + 8) !== method
    ) throw invalid();
    const start = local + 30 + u16(local + 26) + u16(local + 28);
    if (start + compressed > u32(end + 16)) throw invalid();
    if (method === 0) {
      if (expected !== compressed) throw invalid();
    } else if (method === 8) {
      let actual = 0;
      const inflater = new Inflate((chunk) => {
        actual += chunk.length;
        if (actual > expected) throw invalid();
      });
      for (let n = 0; n < compressed; n += 2048) {
        inflater.push(
          data.subarray(start + n, start + Math.min(n + 2048, compressed)),
          n + 2048 >= compressed,
        );
      }
      if (actual !== expected) throw invalid();
    } else throw invalid();
    expanded += expected;
    entry += 46 + u16(entry + 28) + u16(entry + 30) + u16(entry + 32);
  }
  if (entry !== end) throw invalid();
}
