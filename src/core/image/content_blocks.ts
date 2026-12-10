/**
 * Chat attachment and message content block types.
 *
 * @module
 */

import type { DocumentReading } from "./document_processing.ts";

/** Source metadata used to classify an attachment before admitting it to a draft. */
export interface ChatFileSource {
  readonly clipboardImage?: true;
  readonly name: string;
  readonly origin?: string;
}

/** A text content block. */
export interface TextContentBlock {
  readonly clipboardTicket?: string;
  readonly origin?: "clipboard";
  readonly type: "text";
  readonly text: string;
}

/** An image content block with base64-encoded data. */
export interface ImageContentBlock {
  readonly intakeTicket?: string;
  readonly clipboardTicket?: string;
  readonly origin?: string;
  readonly type: "image";
  readonly name?: string;
  readonly thumbnail?: string;
  readonly thumbnailVersion?: 2;
  readonly source: {
    readonly type: "base64";
    readonly media_type: string;
    readonly data: string;
  };
}

/** An original file attached to a chat message. */
export interface FileContentBlock {
  readonly intakeTicket?: string;
  readonly clipboardTicket?: string;
  readonly origin?: string;
  readonly documentReading?: DocumentReading;
  readonly thumbnail?: string;
  readonly type: "file";
  readonly name: string;
  readonly data: string;
  /** Bounded text extracted by the gateway. */
  readonly excerpt?: string;
}

export type ChatAttachment = ImageContentBlock | FileContentBlock;

/** A content block in a message. */
export type ModelContentBlock = TextContentBlock | ImageContentBlock;
export type ContentBlock = ModelContentBlock | FileContentBlock;

/** Message content: either a plain string or an array of content blocks. */
export type MessageContent = string | readonly ContentBlock[];
