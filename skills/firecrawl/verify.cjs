"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

function parseFrontmatter(markdown) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(markdown);
  assert.ok(match, "SKILL.md must start with YAML frontmatter delimited by ---");
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    fields[key] = val;
  }
  return { fields, body: markdown.slice(match[0].length) };
}

function main() {
  const skillMdPath = path.join(__dirname, "SKILL.md");
  assert.ok(fs.existsSync(skillMdPath), `SKILL.md must exist at ${skillMdPath}`);

  const raw = fs.readFileSync(skillMdPath, "utf8");
  const { fields, body } = parseFrontmatter(raw);

  assert.equal(fields.name, "firecrawl", "frontmatter 'name' must be 'firecrawl'");
  assert.ok(
    typeof fields.description === "string" && fields.description.length > 0,
    "frontmatter 'description' must be a non-empty string"
  );
  assert.equal(
    fields.description,
    "Search the web and scrape clean markdown content using Firecrawl."
  );

  assert.ok(body.includes("/v2/search") && body.includes("/v2/scrape"));
  assert.ok(body.includes("POST /search"), "SKILL.md body should document POST /search");
  assert.ok(body.includes("POST /scrape"), "SKILL.md body should document POST /scrape");
  assert.ok(body.includes("6000"), "SKILL.md body should document default 6000 max_markdown_chars");
  assert.ok(body.includes("firecrawl"), "SKILL.md body should reference service name 'firecrawl'");

  console.log("[skills/firecrawl/verify] SKILL.md verification passed.");
}

main();
