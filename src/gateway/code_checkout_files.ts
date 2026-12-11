/** Resolve classified checkout references into the shared Chat file blocks. */
import {
  checkoutFileLabel,
  checkoutFileLines,
  type CheckoutFileReference,
  CheckoutReferenceError,
} from "../core/conversation/checkout_file_references.ts";
import { type FileContentBlock } from "../core/image/content.ts";
import { readableDocument } from "../core/image/chat_file_text.ts";
import { redactCredentialLines, redactCredentialText } from "../core/logger/redactor.ts";
import { readWorkspaceAttachment } from "../exec/attachment_identity.ts";

const sourceLimit = 256_000;
const fileLimit = 8_000;
const totalLimit = 24_000;

export async function resolveCheckoutFiles(
  repository: string,
  references: readonly CheckoutFileReference[],
  authorize: (path: string) => Promise<boolean>,
): Promise<FileContentBlock[]> {
  const files: FileContentBlock[] = [];
  const encoder = new TextEncoder();
  let remaining = totalLimit;
  for (const reference of references) {
    const { path, start, end } = reference;
    if (!await authorize(path)) {
      throw new CheckoutReferenceError(
        "A checkout file is unavailable under the project read policy.",
      );
    }
    try {
      const bytes = readWorkspaceAttachment(
        repository,
        path,
        start === undefined ? fileLimit : sourceLimit,
      );
      const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
        .decode(bytes);
      if (/[\p{Cc}]/u.test(source.replaceAll(/[\t\r\n]/g, ""))) {
        throw Error("Binary file.");
      }
      let excerpt = source;
      if (start !== undefined) {
        const lines = checkoutFileLines(source);
        const last = end ?? lines.length;
        if (start > last || last > lines.length) {
          throw new CheckoutReferenceError(
            "A selected line range is outside the checkout file.",
          );
        }
        if (last - start >= 200) {
          throw new CheckoutReferenceError(
            "Choose an inclusive range of up to 200 lines.",
          );
        }
        excerpt = lines.slice(start - 1, end).join("\n");
        if (end === undefined && source.endsWith("\n")) excerpt += "\n";
      }
      const label = checkoutFileLabel(reference);
      const contents = `Checkout reference: ${label}\n\n${excerpt}`;
      const original = encoder.encode(contents);
      // Read the whole authorized source before selecting rows. A credential
      // prefix on the previous row can protect text inside the requested range.
      const visible = redactCredentialLines(source);
      const displayLabel = redactCredentialText(label);
      let data = original;
      if (visible !== source || displayLabel !== label) {
        const displayed = start === undefined ? visible : visible.split("\n").slice(start - 1, end).join("\n");
        data = encoder.encode(`Checkout reference: ${displayLabel}\n\n${displayed}`);
      }
      const size = Math.max(original.byteLength, data.byteLength);
      if (size > Math.min(fileLimit, remaining)) {
        throw new CheckoutReferenceError(
          "The selected checkout text exceeds the attachment limit. Choose fewer lines or files.",
        );
      }
      remaining -= size;
      const basename = path.slice(path.lastIndexOf("/") + 1);
      const file: FileContentBlock = {
        type: "file",
        name: basename,
        data: data.toBase64(),
      };
      const name = start !== undefined
        ? checkoutFileLabel({ ...reference, path: basename })
        : readableDocument(file)
        ? basename + ".txt"
        : basename;
      files.push({ ...file, name });
    } catch (error) {
      if (error instanceof CheckoutReferenceError) throw error;
      throw new CheckoutReferenceError(
        "A checkout file could not be read safely. Choose an unchanged text file in the checkout.",
      );
    }
  }
  return files;
}
