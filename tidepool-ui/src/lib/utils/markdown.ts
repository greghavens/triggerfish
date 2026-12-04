/**
 * Markdown rendering with marked + DOMPurify.
 */

import { Marked, type TokenizerAndRendererExtension } from "marked";
import DOMPurify from "dompurify";
import katex from "katex";

function mathExtension(displayMode: boolean): TokenizerAndRendererExtension {
  const name = displayMode ? "displayMath" : "inlineMath";
  const opening = /\\\(|\$(?![\s$])/;
  const pattern = displayMode
    ? /^(?:\\\[([\s\S]{1,8000}?)\\\]|\$\$([\s\S]{1,8000}?)\$\$)[ \t]*(?:\n|$)/
    : /^(?:\\\(([^\n]{1,8000}?)\\\)|\$(?![\s$])([^$`\n]{0,7999}?[^\s$`])\$(?![\d$]))/;

  return {
    name,
    level: displayMode ? "block" : "inline",
    start(source) {
      if (displayMode) {
        const start = /\n(?=\\\[|\$\$)/.exec(source);
        return start ? start.index + 1 : undefined;
      }
      const index = source.search(opening);
      return index < 0 ? undefined : index;
    },
    tokenizer(source) {
      const match = pattern.exec(source);
      if (!match) return;
      const text = (match[1] ?? match[2]).trim();
      if (text) return { type: name, raw: match[0], text };
    },
    renderer(token) {
      const math = katex.renderToString(token.text, {
        output: "mathml",
        displayMode,
        trust: false,
        throwOnError: false,
        maxSize: 10,
      });
      return displayMode ? '<div class="chat-math">' + math + '</div>\n' : math;
    },
  };
}

const markdown = new Marked({
  async: false,
  gfm: true,
  breaks: true,
  extensions: [mathExtension(true), mathExtension(false)],
});

/** Render Markdown and math to sanitized HTML. */
export function renderMarkdown(text: string): string {
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/g, "");
  return DOMPurify.sanitize(markdown.parse(cleaned) as string);
}
