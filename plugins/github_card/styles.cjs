'use strict';

const PRIMER_CSS = `
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body {
  margin: 0;
  padding: 0;
  width: 720px;
  background: #ffffff;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", "Noto Sans CJK SC", "Noto Sans CJK JP", "Noto Color Emoji", "DejaVu Sans", Helvetica, Arial, sans-serif;
  color: #1f2328;
  -webkit-font-smoothing: antialiased;
}
#github-card {
  width: 720px;
  display: flex;
  flex-direction: column;
  background: #ffffff;
  border: none;
  border-radius: 0;
  box-shadow: none;
  overflow: hidden;
}
.octicon { display: inline-block; vertical-align: text-bottom; flex-shrink: 0; }

/* Top Primer Repository Context Bar */
.gh-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 24px;
  background: #f6f8fa;
  border-bottom: 1px solid #d0d7de;
  font-size: 13.5px;
  color: #656d76;
  gap: 12px;
}
.gh-topbar-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.gh-topbar-left .octicon { color: #1f2328; }
.gh-repo-crumb {
  color: #1f2328;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.gh-repo-crumb .owner { color: #656d76; font-weight: 400; }
.gh-repo-crumb .slash { color: #8c959f; margin: 0 3px; }
.gh-repo-crumb .repo { color: #1f2328; font-weight: 600; }
.gh-topbar-right {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 500;
  color: #656d76;
  background: #ffffff;
  border: 1px solid #d0d7de;
  border-radius: 999px;
  padding: 2px 10px;
  flex-shrink: 0;
}

/* Main Content Body */
.gh-main {
  flex: 1 0 auto;
  padding: 20px 24px 18px;
  background: #ffffff;
}

/* Repo Header */
.gh-repo-head {
  display: flex;
  align-items: center;
  gap: 14px;
}
.gh-avatar-lg {
  width: 48px;
  height: 48px;
  border-radius: 50%;
  border: 1px solid rgba(31, 35, 40, 0.15);
  background: #f6f8fa;
  object-fit: cover;
  flex-shrink: 0;
}
.gh-avatar-lg.org { border-radius: 8px; }
.gh-avatar-fallback {
  display: flex;
  align-items: center;
  justify-content: center;
  color: #656d76;
}
.gh-repo-title-wrap { flex: 1; min-width: 0; }
.gh-repo-title-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  line-height: 1.3;
}
.gh-repo-name {
  font-size: 21px;
  color: #0969da;
  word-break: break-word;
}
.gh-repo-name .owner { font-weight: 400; }
.gh-repo-name .slash { color: #656d76; margin: 0 2px; font-weight: 400; }
.gh-repo-name .repo { font-weight: 600; }

.gh-pill-outline {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  padding: 0 8px;
  border-radius: 999px;
  color: #656d76;
  border: 1px solid #d0d7de;
  background: transparent;
}
.gh-pill-warn {
  color: #9a6700;
  background: #fff8c5;
  border-color: rgba(154, 103, 0, 0.4);
}
.gh-pill-success-outline {
  color: #1a7f37;
  background: #dafbe1;
  border-color: rgba(26, 127, 55, 0.4);
  font-weight: 600;
}

.gh-fork-note {
  margin-top: 4px;
  font-size: 12px;
  color: #656d76;
  display: flex;
  align-items: center;
  gap: 4px;
}
.gh-repo-desc {
  margin-top: 14px;
  font-size: 15px;
  line-height: 1.55;
  color: #1f2328;
  display: -webkit-box;
  -webkit-line-clamp: 4;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}
.gh-homepage {
  margin-top: 10px;
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  color: #0969da;
  font-weight: 500;
}
.gh-homepage .octicon { color: #656d76; }
.gh-topics {
  margin-top: 14px;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.gh-topic {
  background: #ddf4ff;
  color: #0969da;
  font-size: 12px;
  font-weight: 500;
  line-height: 20px;
  padding: 1px 10px;
  border-radius: 999px;
}

/* Language Progress Bar & Legend */
.gh-lang-section { margin-top: 18px; }
.gh-lang-bar {
  height: 8px;
  border-radius: 999px;
  overflow: hidden;
  display: flex;
  gap: 2px;
  background: #eff1f3;
}
.gh-lang-seg { height: 100%; min-width: 4px; }
.gh-lang-legend {
  margin-top: 9px;
  display: flex;
  flex-wrap: wrap;
  gap: 8px 16px;
  font-size: 12.5px;
}
.gh-lang-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.gh-lang-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
}
.gh-lang-name { color: #1f2328; font-weight: 600; }
.gh-lang-pct { color: #656d76; font-weight: 400; }

/* Issue / PR / Release / Commit Title */
.gh-title {
  font-size: 21px;
  font-weight: 600;
  line-height: 1.35;
  color: #1f2328;
  word-break: break-word;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.gh-title-num {
  color: #656d76;
  font-weight: 300;
  margin-left: 6px;
}
.gh-title-code {
  font-family: ui-monospace, SFMono-Regular, "Noto Sans Mono CJK SC", "DejaVu Sans Mono", monospace;
  font-size: 86%;
  background: rgba(175, 184, 193, 0.22);
  padding: 2px 6px;
  border-radius: 6px;
}

/* Status + Meta Row */
.gh-status-row {
  margin-top: 12px;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 10px;
  font-size: 13.5px;
  color: #656d76;
}
.gh-state-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 12px;
  border-radius: 999px;
  font-size: 13px;
  font-weight: 600;
  color: #ffffff;
  flex-shrink: 0;
}
.gh-state-open { background: #1a7f37; }
.gh-state-merged, .gh-state-completed { background: #8250df; }
.gh-state-closed { background: #cf222e; }
.gh-state-draft, .gh-state-neutral { background: #656d76; }

.gh-meta-author {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: #656d76;
  min-width: 0;
}
.gh-avatar-sm {
  width: 20px;
  height: 20px;
  border-radius: 50%;
  border: 1px solid rgba(31, 35, 40, 0.15);
  object-fit: cover;
  background: #f6f8fa;
  flex-shrink: 0;
}
.gh-author-login { color: #1f2328; font-weight: 600; }

/* PR Branch & Diffstat Row */
.gh-pr-bar {
  margin-top: 10px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  padding: 8px 12px;
  background: #f6f8fa;
  border: 1px solid #d0d7de;
  border-radius: 8px;
  font-size: 12.5px;
}
.gh-branches {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}
.gh-branch-pill {
  font-family: ui-monospace, SFMono-Regular, "Noto Sans Mono CJK SC", "DejaVu Sans Mono", monospace;
  font-size: 12px;
  color: #0969da;
  background: #ddf4ff;
  padding: 2px 8px;
  border-radius: 6px;
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.gh-branch-arrow { color: #656d76; font-weight: 600; }
.gh-diffstat {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-family: ui-monospace, SFMono-Regular, "DejaVu Sans Mono", monospace;
  font-size: 12px;
  font-weight: 600;
}
.gh-diff-add { color: #1a7f37; }
.gh-diff-del { color: #cf222e; }
.gh-diff-blocks {
  display: inline-flex;
  gap: 2px;
  margin-left: 2px;
}
.gh-diff-sq {
  width: 8px;
  height: 8px;
  border-radius: 1.5px;
}
.gh-diff-sq.add { background: #1a7f37; }
.gh-diff-sq.del { background: #cf222e; }
.gh-diff-sq.neu { background: #d0d7de; }

/* Labels Row */
.gh-labels {
  margin-top: 12px;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.gh-label {
  display: inline-flex;
  align-items: center;
  font-size: 12px;
  font-weight: 600;
  line-height: 18px;
  padding: 1px 9px;
  border-radius: 999px;
  border: 1px solid transparent;
}

/* Markdown Body Container */
.gh-body-card {
  margin-top: 14px;
  border: 1px solid #d0d7de;
  border-radius: 8px;
  background: #ffffff;
  overflow: hidden;
}
.gh-body-inner {
  padding: 14px 16px;
  max-height: 410px;
  overflow: hidden;
  position: relative;
}
.gh-body-fade {
  display: none;
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 58px;
  background: linear-gradient(to bottom, rgba(255,255,255,0) 0%, rgba(255,255,255,0.92) 68%, #ffffff 100%);
  align-items: flex-end;
  justify-content: center;
  padding-bottom: 8px;
}
.gh-body-inner.is-clamped .gh-body-fade { display: flex; }
.gh-more-pill {
  font-size: 11.5px;
  font-weight: 600;
  color: #656d76;
  background: #f6f8fa;
  border: 1px solid #d0d7de;
  border-radius: 999px;
  padding: 2px 10px;
}

/* Primer Markdown Typography */
.markdown-body {
  font-size: 14px;
  line-height: 1.55;
  color: #1f2328;
  word-wrap: break-word;
}
.markdown-body > *:first-child { margin-top: 0 !important; }
.markdown-body > *:last-child { margin-bottom: 0 !important; }
.markdown-body h1, .markdown-body h2, .markdown-body h3, .markdown-body h4 {
  margin-top: 14px;
  margin-bottom: 8px;
  font-weight: 600;
  line-height: 1.3;
  color: #1f2328;
}
.markdown-body h1 { font-size: 18px; padding-bottom: 5px; border-bottom: 1px solid #d8dee4; }
.markdown-body h2 { font-size: 16.5px; padding-bottom: 4px; border-bottom: 1px solid #d8dee4; }
.markdown-body h3 { font-size: 14.5px; }
.markdown-body h4 { font-size: 13.5px; color: #656d76; }
.markdown-body p, .markdown-body ul, .markdown-body ol, .markdown-body blockquote, .markdown-body table, .markdown-body pre {
  margin-top: 0;
  margin-bottom: 10px;
}
.markdown-body a { color: #0969da; text-decoration: none; }
.markdown-body strong { font-weight: 600; }
.markdown-body ul, .markdown-body ol { padding-left: 22px; }
.markdown-body li + li { margin-top: 3px; }
.markdown-body ul.gh-task-list { list-style: none; padding-left: 2px; }
.markdown-body li.gh-task-item { display: block; }
.gh-task-box { display: inline-flex; vertical-align: -2px; margin-right: 6px; }
.markdown-body code {
  font-family: ui-monospace, SFMono-Regular, "Noto Sans Mono CJK SC", "DejaVu Sans Mono", monospace;
  font-size: 85%;
  background: rgba(175, 184, 193, 0.2);
  padding: 0.15em 0.4em;
  border-radius: 6px;
}
.markdown-body pre.gh-code-block {
  background: #f6f8fa;
  border: 1px solid #eaeef2;
  border-radius: 6px;
  padding: 10px 12px;
  overflow: hidden;
  line-height: 1.45;
}
.markdown-body pre.gh-code-block code {
  background: transparent;
  padding: 0;
  font-size: 12.5px;
  white-space: pre-wrap;
  word-break: break-all;
}
.markdown-body blockquote {
  padding: 2px 12px;
  color: #59636e;
  border-left: 3.5px solid #d0d7de;
}
.markdown-body blockquote > *:last-child { margin-bottom: 0; }

/* GitHub Alerts */
.markdown-body blockquote.gh-alert {
  padding: 8px 12px;
  border-left-width: 4px;
  border-radius: 0 6px 6px 0;
  color: #1f2328;
}
.gh-alert-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-weight: 600;
  font-size: 13.5px;
  margin-bottom: 4px;
}
.gh-alert-note { border-left-color: #0969da; background: rgba(9, 105, 218, 0.05); }
.gh-alert-note .gh-alert-title { color: #0969da; }
.gh-alert-tip { border-left-color: #1a7f37; background: rgba(26, 127, 55, 0.05); }
.gh-alert-tip .gh-alert-title { color: #1a7f37; }
.gh-alert-important { border-left-color: #8250df; background: rgba(130, 80, 223, 0.05); }
.gh-alert-important .gh-alert-title { color: #8250df; }
.gh-alert-warning { border-left-color: #9a6700; background: rgba(154, 103, 0, 0.06); }
.gh-alert-warning .gh-alert-title { color: #9a6700; }
.gh-alert-caution { border-left-color: #cf222e; background: rgba(207, 34, 46, 0.05); }
.gh-alert-caution .gh-alert-title { color: #cf222e; }

.markdown-body table {
  border-collapse: collapse;
  width: 100%;
  font-size: 12.5px;
}
.markdown-body th, .markdown-body td {
  border: 1px solid #d0d7de;
  padding: 5px 10px;
}
.markdown-body th { background: #f6f8fa; font-weight: 600; }
.markdown-body tr:nth-child(2n) td { background: #f6f8fa; }
.markdown-body hr { border: 0; border-top: 1px solid #d8dee4; margin: 12px 0; }

.gh-md-image-wrap { margin: 8px 0; }
.gh-md-image {
  max-width: 100%;
  max-height: 220px;
  border-radius: 6px;
  border: 1px solid #d0d7de;
  object-fit: contain;
  display: block;
}
.gh-img-pill {
  display: inline-block;
  font-size: 12px;
  color: #656d76;
  background: #f6f8fa;
  border: 1px solid #d0d7de;
  border-radius: 6px;
  padding: 1px 7px;
}

/* Commit Specific Box */
.gh-sha-pill {
  font-family: ui-monospace, SFMono-Regular, "DejaVu Sans Mono", monospace;
  font-size: 12.5px;
  font-weight: 600;
  color: #1f2328;
  background: #f6f8fa;
  border: 1px solid #d0d7de;
  border-radius: 6px;
  padding: 2px 8px;
}
.gh-commit-desc {
  margin-top: 10px;
  padding: 10px 12px;
  background: #f6f8fa;
  border: 1px solid #d0d7de;
  border-radius: 6px;
  font-family: ui-monospace, SFMono-Regular, "Noto Sans Mono CJK SC", "DejaVu Sans Mono", monospace;
  font-size: 12.5px;
  color: #59636e;
  white-space: pre-wrap;
  max-height: 150px;
  overflow: hidden;
}
.gh-files-list {
  margin-top: 12px;
  border: 1px solid #d0d7de;
  border-radius: 8px;
  overflow: hidden;
  font-size: 12.5px;
}
.gh-file-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 12px;
  border-bottom: 1px solid #eaeef2;
}
.gh-file-row:last-child { border-bottom: none; }
.gh-file-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.gh-file-status {
  font-family: ui-monospace, monospace;
  font-size: 11px;
  font-weight: 700;
  width: 18px;
  height: 18px;
  border-radius: 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.gh-file-status.added { color: #1a7f37; background: #dafbe1; }
.gh-file-status.removed { color: #cf222e; background: #ffebe9; }
.gh-file-status.modified, .gh-file-status.renamed { color: #9a6700; background: #fff8c5; }
.gh-file-name {
  font-family: ui-monospace, SFMono-Regular, "Noto Sans Mono CJK SC", "DejaVu Sans Mono", monospace;
  color: #1f2328;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Footer Stats & Metadata Bar */
.gh-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px 16px;
  padding: 12px 24px;
  border-top: 1px solid #d0d7de;
  background: #f6f8fa;
  font-size: 13px;
  color: #656d76;
}
.gh-footer-stats {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 14px;
}
.gh-stat {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: #656d76;
}
.gh-stat strong { color: #1f2328; font-weight: 600; }
.gh-reactions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.gh-reaction-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 8px;
  border-radius: 999px;
  background: #ffffff;
  border: 1px solid #d0d7de;
  font-size: 12px;
  color: #1f2328;
}
.gh-reaction-emoji {
  font-family: "Noto Color Emoji", sans-serif;
  line-height: 1;
}
.gh-footer-right {
  font-size: 12.5px;
  color: #656d76;
  margin-left: auto;
}

/* highlight.js GitHub Primer Light syntax theme */
.hljs { color: #1f2328; }
.hljs-doctag, .hljs-keyword, .hljs-meta .hljs-keyword, .hljs-template-tag, .hljs-template-variable, .hljs-type, .hljs-variable.language_ { color: #cf222e; }
.hljs-title, .hljs-title.class_, .hljs-title.class_.inherited__, .hljs-title.function_ { color: #8250df; }
.hljs-attr, .hljs-attribute, .hljs-literal, .hljs-meta, .hljs-number, .hljs-operator, .hljs-variable, .hljs-selector-attr, .hljs-selector-class, .hljs-selector-id { color: #0550ae; }
.hljs-regexp, .hljs-string, .hljs-meta .hljs-string { color: #0a3069; }
.hljs-built_in, .hljs-symbol { color: #953800; }
.hljs-comment, .hljs-code, .hljs-formula { color: #6e7781; }
.hljs-name, .hljs-quote, .hljs-selector-tag, .hljs-selector-pseudo { color: #116329; }
.hljs-addition { color: #116329; background-color: #dafbe1; }
.hljs-deletion { color: #82071e; background-color: #ffebe9; }
`;

module.exports = { PRIMER_CSS };
