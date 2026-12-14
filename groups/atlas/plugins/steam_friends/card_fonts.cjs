"use strict";

const fs = require("node:fs");
const path = require("node:path");

// Each range list comes from the corresponding WOFF2 cmap, excluding the system
// Noto CJK repertoire. The lists are local metadata, never derived from names.
const faces = require("./fonts/index.json").map(({ name, ranges }) => {
  const chars = ranges.replace(/[0-9A-F]+/g, hex => `\\u{${hex}}`).replaceAll(",", "");
  return { name, matches: new RegExp(`[${chars}]`, "u"), rule: null };
});

function fontCss(text) {
  const families = ["Noto Sans CJK SC", "Noto Sans CJK JP", "Noto Sans CJK KR", "Noto Color Emoji"];
  const rules = [];
  const visible = text.replace(/[\x00-\x1f\x7f-\x9f]/g, "");
  // Do not attach large symbol and script fonts to ordinary Chinese/Latin cards.
  for (const face of faces) {
    if (!face.matches.test(visible)) continue;
    if (!face.rule) {
      const file = path.join(__dirname, "fonts", face.name + ".woff2");
      const data = fs.readFileSync(file).toString("base64");
      face.rule = `@font-face{font-family:'${face.name}';src:url(data:font/woff2;base64,${data}) format('woff2')}`;
    }
    families.push(face.name);
    rules.push(face.rule);
  }
  rules.push(`body { font-family:${families.map(f => `'${f}'`).join(",")} }`);
  return rules.join("\n");
}

module.exports = { fontCss };
