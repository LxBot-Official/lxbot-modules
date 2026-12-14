'use strict';

const MarkdownIt = require('markdown-it');
const hljs = require('highlight.js');
const { octicon, replaceEmojiShortcodes } = require('./icons.cjs');

const ALERT_CONFIG = Object.freeze({
  NOTE: { label: 'Note', icon: 'info', cls: 'gh-alert-note' },
  TIP: { label: 'Tip', icon: 'light-bulb', cls: 'gh-alert-tip' },
  IMPORTANT: { label: 'Important', icon: 'report', cls: 'gh-alert-important' },
  WARNING: { label: 'Warning', icon: 'alert', cls: 'gh-alert-warning' },
  CAUTION: { label: 'Caution', icon: 'stop', cls: 'gh-alert-caution' }
});

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[ch]));
}

function renderInlineTitle(rawTitle) {
  const withEmoji = replaceEmojiShortcodes(String(rawTitle || '').trim());
  const parts = withEmoji.split(/(`[^`\n]+`)/g);
  return parts.map(part => {
    if (part.length >= 2 && part.startsWith('`') && part.endsWith('`')) {
      return `<code class="gh-title-code">${escapeHtml(part.slice(1, -1))}</code>`;
    }
    return escapeHtml(part);
  }).join('');
}

function preprocessMarkdown(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let text = raw.replace(/\r\n?/g, '\n');

  // Remove HTML comments (very common in GitHub Issue/PR templates)
  text = text.replace(/<!--[\s\S]*?-->/g, '');

  // Transform fenced code blocks temporarily so HTML tag normalization doesn't touch code
  const codeBlocks = [];
  text = text.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, match => {
    const idx = codeBlocks.push(match) - 1;
    return `\u0000CODEBLOCK_${idx}\u0000`;
  });

  // Convert safe <img ... src="https://..."> tags into Markdown image syntax
  text = text.replace(/<img\b[^>]*?\bsrc=["'](https:\/\/[^"'\s>]+)["'][^>]*>/gi, (tag, src) => {
    const altMatch = tag.match(/\balt=["']([^"']*)["']/i);
    const alt = altMatch ? altMatch[1].replace(/[\[\]]/g, '') : 'image';
    return `![${alt}](${src})`;
  });

  // Gracefully unwrap <details> and <summary>
  text = text.replace(/<summary\b[^>]*>([\s\S]*?)<\/summary>/gi, (_, inner) => {
    const clean = inner.replace(/<[^>]+>/g, '').trim();
    return clean ? `\n**▸ ${clean}**\n\n` : '\n';
  });
  text = text.replace(/<\/?details\b[^>]*>/gi, '\n');
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/<\/?(?:p|div|sub|sup|kbd)\b[^>]*>/gi, '');

  // Replace :emoji: shortcodes outside inline code
  text = text.split(/(`[^`\n]+`)/g).map(seg => {
    if (seg.startsWith('`') && seg.endsWith('`')) return seg;
    return replaceEmojiShortcodes(seg);
  }).join('');

  // Restore fenced code blocks
  text = text.replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_, idx) => codeBlocks[Number(idx)] || '');

  // Collapse excessive blank lines
  text = text.replace(/\n{3,}/g, '\n\n').trim();

  // Bound raw markdown input length so huge 100KB logs don't stall layout
  if (text.length > 6000) {
    text = text.slice(0, 6000) + '\n\n…';
  }
  return text;
}

function isAllowedImageOrigin(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' || u.username || u.password || u.port) return false;
    const host = u.hostname.toLowerCase();
    return (
      host === 'github.com' ||
      host === 'www.github.com' ||
      host.endsWith('.githubusercontent.com') ||
      host.endsWith('.githubassets.com')
    );
  } catch {
    return false;
  }
}

function createBaseMarkdown() {
  const md = new MarkdownIt({
    html: false, // Strict XSS / layout safety: raw HTML is escaped
    linkify: true,
    breaks: true,
    typographer: false,
    highlight(str, lang) {
      const trimmed = str.replace(/\n$/, '');
      const lines = trimmed.split('\n');
      const capped = lines.length > 16
        ? lines.slice(0, 16).join('\n') + '\n// …'
        : trimmed;
      if (lang && hljs.getLanguage(lang)) {
        try {
          const out = hljs.highlight(capped, { language: lang, ignoreIllegals: true }).value;
          return `<pre class="gh-code-block"><code class="hljs language-${escapeHtml(lang)}">${out}</code></pre>`;
        } catch {
          // Fallback to plain escaped code
        }
      }
      return `<pre class="gh-code-block"><code class="hljs">${escapeHtml(capped)}</code></pre>`;
    }
  });
  return md;
}

const baseMd = createBaseMarkdown();

function extractFirstImageUrl(rawMarkdown) {
  const cleaned = preprocessMarkdown(rawMarkdown);
  if (!cleaned) return null;
  const tokens = baseMd.parse(cleaned, {});
  const walk = list => {
    for (const tok of list) {
      if (tok.type === 'image') {
        const src = tok.attrGet('src');
        if (src && isAllowedImageOrigin(src)) return src;
      }
      if (Array.isArray(tok.children)) {
        const found = walk(tok.children);
        if (found) return found;
      }
    }
    return null;
  };
  return walk(tokens);
}

const CHECKBOX_CHECKED_SVG =
  '<span class="gh-task-box gh-task-checked">' +
  '<svg width="14" height="14" viewBox="0 0 16 16" fill="none">' +
  '<rect x="0.5" y="0.5" width="15" height="15" rx="3.5" fill="#0969da" stroke="#0969da"/>' +
  '<path d="M12.28 5.22a.75.75 0 0 1 0 1.06l-4.75 4.75a.75.75 0 0 1-1.06 0L3.97 8.53a.75.75 0 1 1 1.06-1.06L7 9.44l4.22-4.22a.75.75 0 0 1 1.06 0Z" fill="#ffffff"/>' +
  '</svg></span>';

const CHECKBOX_UNCHECKED_SVG =
  '<span class="gh-task-box gh-task-unchecked">' +
  '<svg width="14" height="14" viewBox="0 0 16 16" fill="none">' +
  '<rect x="0.75" y="0.75" width="14.5" height="14.5" rx="3.5" fill="#ffffff" stroke="#8c959f" stroke-width="1.2"/>' +
  '</svg></span>';

function renderMarkdown(rawMarkdown, { firstImageUrl = null, firstImageDataUri = null } = {}) {
  const cleaned = preprocessMarkdown(rawMarkdown);
  if (!cleaned) return '';

  const md = createBaseMarkdown();
  let usedFirstImage = false;

  // Custom image renderer: embed Data URI for the first downloaded image, safe badge for others
  md.renderer.rules.image = (tokens, idx) => {
    const tok = tokens[idx];
    const src = tok.attrGet('src') || '';
    const alt = tok.content || 'image';
    if (!usedFirstImage && firstImageDataUri && (!firstImageUrl || src === firstImageUrl)) {
      usedFirstImage = true;
      return `<div class="gh-md-image-wrap"><img class="gh-md-image" src="${firstImageDataUri}" alt="${escapeHtml(alt)}" /></div>`;
    }
    const label = alt && alt.toLowerCase() !== 'image' ? alt.slice(0, 36) : 'Image';
    return `<span class="gh-img-pill">🖼 ${escapeHtml(label)}</span>`;
  };

  // Transform GFM Task Lists & GitHub Alerts in AST
  md.core.ruler.after('inline', 'github_enhancements', state => {
    const tokens = state.tokens;

    for (let i = 0; i < tokens.length; i++) {
      // 1. Task list items: list_item_open -> paragraph_open -> inline starting with "[ ] " or "[x] "
      if (
        tokens[i].type === 'list_item_open' &&
        tokens[i + 1]?.type === 'paragraph_open' &&
        tokens[i + 2]?.type === 'inline' &&
        Array.isArray(tokens[i + 2].children) &&
        tokens[i + 2].children.length > 0
      ) {
        const firstChild = tokens[i + 2].children[0];
        if (firstChild.type === 'text') {
          const m = firstChild.content.match(/^\[([ xX])\]\s+/);
          if (m) {
            const checked = m[1].toLowerCase() === 'x';
            firstChild.content = firstChild.content.slice(m[0].length);
            const htmlTok = new state.Token('html_inline', '', 0);
            htmlTok.content = checked ? CHECKBOX_CHECKED_SVG : CHECKBOX_UNCHECKED_SVG;
            tokens[i + 2].children.unshift(htmlTok);
            tokens[i].attrJoin('class', 'gh-task-item');
            // Mark parent bullet_list_open as task list
            for (let p = i - 1; p >= 0; p--) {
              if (tokens[p].type === 'bullet_list_open' && tokens[p].level === tokens[i].level - 1) {
                tokens[p].attrJoin('class', 'gh-task-list');
                break;
              }
            }
          }
        }
      }

      // 2. GitHub Alerts: blockquote_open -> paragraph_open -> inline starting with "[!NOTE]" etc.
      if (
        tokens[i].type === 'blockquote_open' &&
        tokens[i + 1]?.type === 'paragraph_open' &&
        tokens[i + 2]?.type === 'inline' &&
        Array.isArray(tokens[i + 2].children) &&
        tokens[i + 2].children.length > 0
      ) {
        const children = tokens[i + 2].children;
        const firstChild = children[0];
        if (firstChild.type === 'text') {
          const m = firstChild.content.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/i);
          if (m) {
            const kind = m[1].toUpperCase();
            const cfg = ALERT_CONFIG[kind];
            if (cfg) {
              firstChild.content = firstChild.content.slice(m[0].length);
              if (!firstChild.content && children[1]?.type === 'softbreak') {
                children.splice(0, 2);
              } else if (!firstChild.content && children[1]?.type === 'hardbreak') {
                children.splice(0, 2);
              }
              tokens[i].attrJoin('class', `gh-alert ${cfg.cls}`);
              const titleTok = new state.Token('html_block', '', 0);
              titleTok.content = `<div class="gh-alert-title">${octicon(cfg.icon, { size: 16 })}${escapeHtml(cfg.label)}</div>`;
              tokens.splice(i + 1, 0, titleTok);
              i++;
            }
          }
        }
      }
    }
  });

  return md.render(cleaned);
}

module.exports = {
  escapeHtml,
  renderInlineTitle,
  preprocessMarkdown,
  isAllowedImageOrigin,
  extractFirstImageUrl,
  renderMarkdown
};
