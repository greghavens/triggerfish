/**
 * Thinking sub-module — stream filter for `<think>`/`<thinking>` tags.
 * @module
 */

export type {
  CharAccumulator,
  FilterState,
  ThinkFilterResult,
  ThinkFilterState,
  ThinkingFilter,
} from "../../../core/streaming/think_filter_types.ts";
export {
  CLOSE_TAG_RE,
  EMPTY_RESULT,
  OPEN_TAG_RE,
  THINK_BUFFER_MAX,
} from "../../../core/streaming/think_filter_types.ts";

export { filterBufferingChunk } from "../../../core/streaming/think_filter_buffer.ts";

export { createThinkingFilter } from "../../../core/streaming/think_filter.ts";
