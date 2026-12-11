/** Bounds raster dimensions before handing an image to a decoder or model provider. */
export const MAX_ATTACHMENT_PIXELS = 16_000_000;
const maxDimension = 8192;

function png(
  view: DataView,
  tag: (offset: number, expected: string) => boolean,
) {
  if (
    view.byteLength < 45 || view.getUint32(0) !== 0x89504e47 ||
    view.getUint32(4) !== 0x0d0a1a0a || view.getUint32(8) !== 13 ||
    !tag(12, "IHDR")
  ) return;
  let image = false;
  for (let offset = 33; offset + 12 <= view.byteLength;) {
    const length = view.getUint32(offset);
    const end = offset + 12 + length;
    if (
      end > view.byteLength || tag(offset + 4, "acTL") ||
      tag(offset + 4, "IHDR")
    ) return;
    if (tag(offset + 4, "IDAT")) image = true;
    if (tag(offset + 4, "IEND")) {
      if (image && !length && end === view.byteLength) {
        return [view.getUint32(16), view.getUint32(20)];
      }
      return;
    }
    offset = end;
  }
}

function jpeg(view: DataView) {
  if (
    view.byteLength < 12 || view.getUint16(0) !== 0xffd8 ||
    view.getUint16(view.byteLength - 2) !== 0xffd9
  ) return;
  let size: number[] | undefined;
  for (let offset = 2; offset + 3 < view.byteLength;) {
    if (view.getUint8(offset++) !== 0xff) return;
    while (offset < view.byteLength && view.getUint8(offset) === 0xff) offset++;
    if (offset + 2 >= view.byteLength) return;
    const marker = view.getUint8(offset++);
    const length = view.getUint16(offset);
    if (length < 2 || offset + length > view.byteLength) return;
    if (marker === 0xda) return size;
    if ([0xc0, 0xc1, 0xc2].includes(marker)) {
      if (size || length < 8) return;
      size = [view.getUint16(offset + 5), view.getUint16(offset + 3)];
    }
    offset += length;
  }
}

function webp(
  view: DataView,
  tag: (offset: number, expected: string) => boolean,
) {
  if (
    view.byteLength < 30 || !tag(0, "RIFF") || !tag(8, "WEBP") ||
    view.getUint32(4, true) + 8 !== view.byteLength
  ) return;
  let canvas: number[] | undefined;
  let size: number[] | undefined;
  function uint24(offset: number) {
    return view.getUint16(offset, true) + view.getUint8(offset + 2) * 65536;
  }
  let offset = 12;
  for (; offset + 8 <= view.byteLength;) {
    const length = view.getUint32(offset + 4, true);
    const at = offset + 8;
    const end = at + length + length % 2;
    if (end > view.byteLength || tag(offset, "ANIM") || tag(offset, "ANMF")) {
      return;
    }
    if (tag(offset, "VP8X")) {
      if (length !== 10 || canvas || view.getUint8(at) & 2) return;
      canvas = [uint24(at + 4) + 1, uint24(at + 7) + 1];
    } else if (tag(offset, "VP8 ")) {
      if (size || length < 10 || !tag(at + 3, "\x9d\x01\x2a")) return;
      size = [
        view.getUint16(at + 6, true) & 0x3fff,
        view.getUint16(at + 8, true) & 0x3fff,
      ];
    } else if (tag(offset, "VP8L")) {
      if (size || length < 5 || view.getUint8(at) !== 0x2f) return;
      const packed = view.getUint32(at + 1, true);
      size = [(packed & 0x3fff) + 1, ((packed >>> 14) & 0x3fff) + 1];
    }
    offset = end;
  }
  if (
    offset === view.byteLength && size &&
    (!canvas || canvas.every((dimension, index) => dimension === size![index]))
  ) return size;
}

function gif(
  view: DataView,
  tag: (offset: number, expected: string) => boolean,
) {
  if (view.byteLength < 14 || !(tag(0, "GIF87a") || tag(0, "GIF89a"))) return;
  const width = view.getUint16(6, true);
  const height = view.getUint16(8, true);
  const tableLength = (flags: number) =>
    flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0;
  let offset = 13 + tableLength(view.getUint8(10));
  let image = false;
  while (offset < view.byteLength) {
    const block = view.getUint8(offset++);
    if (block === 0x3b) {
      return image && offset === view.byteLength ? [width, height] : undefined;
    }
    if (block === 0x2c) {
      if (image || offset + 9 > view.byteLength) return;
      const left = view.getUint16(offset, true),
        top = view.getUint16(offset + 2, true);
      const w = view.getUint16(offset + 4, true),
        h = view.getUint16(offset + 6, true);
      if (!w || !h || left + w > width || top + h > height) return;
      image = true;
      offset += 10 + tableLength(view.getUint8(offset + 8));
    } else if (block === 0x21) {
      offset++;
    } else return;
    while (offset < view.byteLength) {
      const length = view.getUint8(offset++);
      if (!length) break;
      offset += length;
    }
  }
}

export function attachmentImagePixels(
  bytes: Uint8Array,
  mediaType: string,
): number | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number, expected: string) =>
    offset + expected.length <= bytes.length &&
    [...expected].every((char, index) =>
      bytes[offset + index] === char.charCodeAt(0)
    );
  const size = mediaType === "image/png"
    ? png(view, tag)
    : mediaType === "image/jpeg"
    ? jpeg(view)
    : mediaType === "image/webp"
    ? webp(view, tag)
    : mediaType === "image/gif"
    ? gif(view, tag)
    : undefined;
  if (!size) return;
  const [width, height] = size;
  const pixels = width * height;
  if (
    width > 0 && height > 0 && width <= maxDimension &&
    height <= maxDimension &&
    pixels <= MAX_ATTACHMENT_PIXELS
  ) return pixels;
}
