// Check the rules that can be decided from component CSS. Layout and interaction
// are exercised by the browser suite and the design guide's review criteria.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "svelte/compiler";

const src = fileURLToPath(new URL("../src/", import.meta.url));
const violations = [];

function inspect(node, file, source) {
  if (node.type === "Declaration") {
    const { property, value } = node;
    let message;
    if (/^(font|font-size|border-radius)$/.test(property) && /[\d.]+(?:px|rem|em|pt)\b/.test(value)) {
      message = "Use the shared typography or radius token.";
    } else if (/#(?:[a-f\d]{3,8})\b|\brgba?\(/i.test(value)) {
      message = "Define palette colors in tokens.css.";
    } else if (property === "color" && value.includes("var(--fg3)")) {
      message = "Use --fg2 or --fg for readable text.";
    } else if (property === "outline" && /^(none|0)$/.test(value)) {
      message = "Keep the shared keyboard focus ring.";
    }
    if (message) {
      const line = source.slice(0, node.start).split("\n").length;
      violations.push(`${relative(src, file)}:${line}  ${message}  (${property}: ${value})`);
    }
  }
  for (const child of node.block?.children ?? node.children ?? []) inspect(child, file, source);
}

function scan(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name);
    if (entry.isDirectory()) scan(file);
    else if (entry.name.endsWith(".svelte")) {
      const source = readFileSync(file, "utf8");
      const { css } = parse(source, { filename: file, modern: true });
      if (css) inspect(css, file, source);
    }
  }
}

scan(src);
if (violations.length) {
  console.error(violations.join("\n"));
  process.exitCode = 1;
}
