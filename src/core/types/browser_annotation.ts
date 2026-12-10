/** @module core/types/browser_annotation */

/** Pixel coordinates refer to the immutable PNG displayed to the owner. */
export interface BrowserAnnotationImage {
  readonly png: string;
  readonly width: number;
  readonly height: number;
  readonly preview: string;
}

export interface BrowserAnnotationMark {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly note: string;
}

export function parseBrowserAnnotation(
  raw: unknown,
  image: BrowserAnnotationImage,
): BrowserAnnotationMark[] | undefined {
  if (typeof raw !== "string" || raw.length > 4000) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const m = /^(\d+),(\d+),(\d+),(\d+)\s*\|\s*(.+)$/u.exec(raw.trim());
    if (!m) return;
    parsed = [{
      x: Number(m[1]),
      y: Number(m[2]),
      width: Number(m[3]),
      height: Number(m[4]),
      note: m[5],
    }];
  }
  if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 4) return;
  const marks: BrowserAnnotationMark[] = [];
  for (const mark of parsed) {
    if (
      !mark || typeof mark !== "object" ||
      Object.keys(mark).some((k) =>
        !["x", "y", "width", "height", "note"].includes(k)
      )
    ) return;
    const { x, y, width, height, note } = mark;
    if (
      ![x, y, width, height].every(Number.isSafeInteger) || x < 0 || y < 0 ||
      width <= 0 || height <= 0 || x + width > image.width ||
      y + height > image.height || typeof note !== "string" || !note.trim() ||
      note.length > 500 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(note)
    ) return;
    marks.push({ x, y, width, height, note: note.trim() });
  }
  return marks;
}
