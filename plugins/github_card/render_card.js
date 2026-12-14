'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { octicon, getLanguageColor, replaceEmojiShortcodes, REACTION_EMOJIS } = require('./icons.cjs');
const { escapeHtml, renderInlineTitle, renderMarkdown } = require('./markdown.cjs');
const { PRIMER_CSS } = require('./styles.cjs');

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/opt/lxbot/artifacts/browser/chrome-linux64/chrome',
  '/usr/lib/chromium/chromium',
  '/usr/bin/chromium'
].filter(Boolean);

function resolveChromeExecutable() {
  for (const candidate of CHROME_CANDIDATES) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch { /* ignore */ }
  }
  throw new Error('No Chromium executable found for github_card rendering');
}

function formatCompactNumber(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}m`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(Math.round(n));
}

function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  let h = 0, s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case r: h = ((g - b) / d + (g < b ? 6 : 0)) / 6; break;
      case g: h = ((b - r) / d + 2) / 6; break;
      default: h = ((r - g) / d + 4) / 6; break;
    }
  }
  return [Math.round(h * 360), Math.round(s * 100), Math.round(l * 100)];
}

// Compute Primer light-mode tinted label style with guaranteed readable text contrast
function computeLabelStyle(rawColor) {
  const cleaned = String(rawColor || '').replace(/^#/, '').trim();
  if (!/^[0-9a-f]{6}$/i.test(cleaned)) {
    return { bg: '#f6f8fa', border: '#d0d7de', fg: '#1f2328' };
  }
  const r = parseInt(cleaned.slice(0, 2), 16);
  const g = parseInt(cleaned.slice(2, 4), 16);
  const b = parseInt(cleaned.slice(4, 6), 16);
  const [h, s, l] = rgbToHsl(r, g, b);

  // Near-white or very low saturation neutral labels
  if (l >= 92 || s <= 8) {
    return { bg: '#f6f8fa', border: '#d0d7de', fg: '#24292f' };
  }
  const fgSat = Math.min(90, Math.max(45, s));
  const fgLight = Math.min(34, Math.max(22, Math.round(l * 0.55)));
  return {
    bg: `rgba(${r}, ${g}, ${b}, 0.14)`,
    border: `rgba(${r}, ${g}, ${b}, 0.38)`,
    fg: `hsl(${h}, ${fgSat}%, ${fgLight}%)`
  };
}

// Official GitHub 5-block diffstat bar
function computeDiffBlocks(additions = 0, deletions = 0) {
  const add = Math.max(0, Number(additions) || 0);
  const del = Math.max(0, Number(deletions) || 0);
  const total = add + del;
  if (total === 0) return ['neu', 'neu', 'neu', 'neu', 'neu'];

  if (total < 5) {
    const blocks = [];
    for (let i = 0; i < add && blocks.length < 5; i++) blocks.push('add');
    for (let i = 0; i < del && blocks.length < 5; i++) blocks.push('del');
    while (blocks.length < 5) blocks.push('neu');
    return blocks;
  }

  let addBlocks = Math.round((add / total) * 5);
  if (add > 0 && addBlocks === 0) addBlocks = 1;
  if (del > 0 && addBlocks === 5) addBlocks = 4;
  const delBlocks = 5 - addBlocks;
  return [
    ...Array(addBlocks).fill('add'),
    ...Array(delBlocks).fill('del')
  ];
}

// Compute multi-language bar segments + legend
function computeLanguageBar(languagesMap, fallbackLanguage) {
  const entries = languagesMap && typeof languagesMap === 'object'
    ? Object.entries(languagesMap).filter(([, bytes]) => Number(bytes) > 0)
    : [];

  if (!entries.length) {
    if (fallbackLanguage && typeof fallbackLanguage === 'string') {
      return [{
        name: fallbackLanguage,
        pct: 100,
        pctText: '100.0%',
        color: getLanguageColor(fallbackLanguage)
      }];
    }
    return [];
  }

  entries.sort((a, b) => Number(b[1]) - Number(a[1]));
  const total = entries.reduce((sum, [, v]) => sum + Number(v), 0);
  if (total <= 0) return [];

  const main = [];
  let otherBytes = 0;
  for (const [name, bytes] of entries) {
    const pct = (Number(bytes) / total) * 100;
    if (main.length < 6 && pct >= 0.6) {
      main.push({
        name,
        pct,
        pctText: `${pct.toFixed(1)}%`,
        color: getLanguageColor(name)
      });
    } else {
      otherBytes += Number(bytes);
    }
  }
  if (otherBytes > 0) {
    const pct = (otherBytes / total) * 100;
    if (pct >= 0.1) {
      main.push({
        name: 'Other',
        pct,
        pctText: `${pct.toFixed(1)}%`,
        color: '#8b949e'
      });
    }
  }
  return main;
}

function renderTopBar(owner, repo, badgeLabel, badgeIcon) {
  return `
  <div class="gh-topbar">
    <div class="gh-topbar-left">
      ${octicon('mark-github', { size: 18 })}
      <span class="gh-repo-crumb">
        <span class="owner">${escapeHtml(owner)}</span><span class="slash">/</span><span class="repo">${escapeHtml(repo)}</span>
      </span>
    </div>
    <div class="gh-topbar-right">
      ${octicon(badgeIcon, { size: 14 })}
      <span>${escapeHtml(badgeLabel)}</span>
    </div>
  </div>`;
}

function renderSmallAvatar(avatarDataUri) {
  if (avatarDataUri) {
    return `<img class="gh-avatar-sm" src="${avatarDataUri}" alt="" />`;
  }
  return `<span class="gh-avatar-sm gh-avatar-fallback">${octicon('mark-github', { size: 13 })}</span>`;
}

function renderLargeAvatar(avatarDataUri, isOrg) {
  const orgCls = isOrg ? ' org' : '';
  if (avatarDataUri) {
    return `<img class="gh-avatar-lg${orgCls}" src="${avatarDataUri}" alt="" />`;
  }
  return `<div class="gh-avatar-lg gh-avatar-fallback${orgCls}">${octicon('repo', { size: 22 })}</div>`;
}

function renderLabels(labels) {
  if (!Array.isArray(labels) || !labels.length) return '';
  const items = labels.slice(0, 10).map(label => {
    const name = typeof label === 'string' ? label : label?.name;
    if (!name) return '';
    const style = computeLabelStyle(typeof label === 'object' ? label.color : '');
    const text = replaceEmojiShortcodes(name);
    return `<span class="gh-label" style="background:${style.bg};border-color:${style.border};color:${style.fg}">${escapeHtml(text)}</span>`;
  }).filter(Boolean);
  return items.length ? `<div class="gh-labels">${items.join('')}</div>` : '';
}

function renderReactions(reactions) {
  if (!reactions || typeof reactions !== 'object') return '';
  const pills = [];
  for (const [key, emoji] of Object.entries(REACTION_EMOJIS)) {
    const count = Number(reactions[key]);
    if (Number.isFinite(count) && count > 0) {
      pills.push(`<span class="gh-reaction-pill"><span class="gh-reaction-emoji">${emoji}</span><span>${formatCompactNumber(count)}</span></span>`);
    }
  }
  return pills.length ? `<div class="gh-reactions">${pills.slice(0, 5).join('')}</div>` : '';
}

function renderMarkdownCard(body, firstImageUrl, firstImageDataUri) {
  const html = renderMarkdown(body, { firstImageUrl, firstImageDataUri });
  if (!html.trim()) return '';
  return `
  <div class="gh-body-card">
    <div class="gh-body-inner" id="gh-md-box">
      <div class="markdown-body">${html}</div>
      <div class="gh-body-fade"><span class="gh-more-pill">Read more on GitHub ↗</span></div>
    </div>
  </div>`;
}

function renderDiffstatHtml(additions, deletions) {
  const blocks = computeDiffBlocks(additions, deletions)
    .map(cls => `<span class="gh-diff-sq ${cls}"></span>`)
    .join('');
  return `
  <span class="gh-diffstat">
    <span class="gh-diff-add">+${formatCompactNumber(additions)}</span>
    <span class="gh-diff-del">-${formatCompactNumber(deletions)}</span>
    <span class="gh-diff-blocks">${blocks}</span>
  </span>`;
}

function buildRepoBody(card) {
  let visBadge = `<span class="gh-pill-outline">Public</span>`;
  if (card.archived) {
    visBadge = `<span class="gh-pill-outline gh-pill-warn">Public archive</span>`;
  } else if (card.isTemplate) {
    visBadge = `<span class="gh-pill-outline">Public template</span>`;
  } else if (card.private) {
    visBadge = `<span class="gh-pill-outline gh-pill-warn">Private</span>`;
  }

  const forkNote = card.fork
    ? `<div class="gh-fork-note">${octicon('repo-forked', { size: 13 })}<span>Forked${card.parentFullName ? ` from ${escapeHtml(card.parentFullName)}` : ''}</span></div>`
    : '';

  const descText = replaceEmojiShortcodes(card.description || '');
  const descHtml = descText
    ? `<div class="gh-repo-desc">${escapeHtml(descText)}</div>`
    : '';

  let homepageHtml = '';
  if (card.homepage && typeof card.homepage === 'string' && card.homepage.trim()) {
    const cleanHome = card.homepage.trim().replace(/^https?:\/\//i, '').replace(/\/$/, '');
    homepageHtml = `<div class="gh-homepage">${octicon('link', { size: 14 })}<span>${escapeHtml(cleanHome)}</span></div>`;
  }

  let topicsHtml = '';
  if (Array.isArray(card.topics) && card.topics.length) {
    const pills = card.topics.slice(0, 9).map(t => `<span class="gh-topic">${escapeHtml(t)}</span>`);
    if (card.topics.length > 9) {
      pills.push(`<span class="gh-topic">+${card.topics.length - 9}</span>`);
    }
    topicsHtml = `<div class="gh-topics">${pills.join('')}</div>`;
  }

  const langs = computeLanguageBar(card.languages, card.language);
  let langHtml = '';
  if (langs.length) {
    const segs = langs.map(l => `<div class="gh-lang-seg" style="width:${l.pct.toFixed(2)}%;background:${l.color}"></div>`).join('');
    const legend = langs.map(l => `
      <span class="gh-lang-item">
        <span class="gh-lang-dot" style="background:${l.color}"></span>
        <span class="gh-lang-name">${escapeHtml(l.name)}</span>
        <span class="gh-lang-pct">${l.pctText}</span>
      </span>`).join('');
    langHtml = `
    <div class="gh-lang-section">
      <div class="gh-lang-bar">${segs}</div>
      <div class="gh-lang-legend">${legend}</div>
    </div>`;
  }

  const stats = [
    `<span class="gh-stat">${octicon('star', { size: 15 })}<strong>${formatCompactNumber(card.stars)}</strong><span>stars</span></span>`,
    `<span class="gh-stat">${octicon('repo-forked', { size: 15 })}<strong>${formatCompactNumber(card.forks)}</strong><span>forks</span></span>`,
    `<span class="gh-stat">${octicon('issue-opened', { size: 15 })}<strong>${formatCompactNumber(card.openIssues)}</strong><span>issues</span></span>`
  ];
  if (card.watchers !== undefined && card.watchers !== null && Number(card.watchers) > 0) {
    stats.push(`<span class="gh-stat">${octicon('eye', { size: 15 })}<strong>${formatCompactNumber(card.watchers)}</strong><span>watching</span></span>`);
  }
  if (card.license) {
    stats.push(`<span class="gh-stat">${octicon('law', { size: 15 })}<span>${escapeHtml(card.license)}</span></span>`);
  }

  return `
  ${renderTopBar(card.owner, card.repo, 'Repository', 'repo')}
  <div class="gh-main">
    <div class="gh-repo-head">
      ${renderLargeAvatar(card.avatarDataUri, card.isOrg)}
      <div class="gh-repo-title-wrap">
        <div class="gh-repo-title-row">
          <span class="gh-repo-name"><span class="owner">${escapeHtml(card.owner)}</span><span class="slash">/</span><span class="repo">${escapeHtml(card.repo)}</span></span>
          ${visBadge}
        </div>
        ${forkNote}
      </div>
    </div>
    ${descHtml}
    ${homepageHtml}
    ${topicsHtml}
    ${langHtml}
  </div>
  <div class="gh-footer">
    <div class="gh-footer-stats">${stats.join('')}</div>
    ${card.updatedAt ? `<div class="gh-footer-right">Updated ${escapeHtml(card.updatedAt)}</div>` : ''}
  </div>`;
}

function buildIssueBody(card) {
  let badgeCls = 'gh-state-open';
  let badgeIcon = 'issue-opened';
  let badgeText = 'Open';
  if (card.state === 'closed') {
    if (card.stateReason === 'not_planned') {
      badgeCls = 'gh-state-neutral';
      badgeIcon = 'skip';
      badgeText = 'Closed · not planned';
    } else {
      badgeCls = 'gh-state-completed';
      badgeIcon = 'issue-closed';
      badgeText = 'Closed';
    }
  }

  const stats = [
    `<span class="gh-stat">${octicon('comment', { size: 15 })}<strong>${formatCompactNumber(card.comments)}</strong><span>comments</span></span>`
  ];
  if (card.milestone) {
    stats.push(`<span class="gh-stat">${octicon('milestone', { size: 15 })}<span>${escapeHtml(card.milestone)}</span></span>`);
  }
  const reactions = renderReactions(card.reactions);
  if (reactions) stats.push(reactions);

  return `
  ${renderTopBar(card.owner, card.repo, 'Issue', 'issue-opened')}
  <div class="gh-main">
    <div class="gh-title">${renderInlineTitle(card.title)}<span class="gh-title-num">#${escapeHtml(card.number)}</span></div>
    <div class="gh-status-row">
      <span class="gh-state-badge ${badgeCls}">${octicon(badgeIcon, { size: 15, color: '#ffffff' })}<span>${badgeText}</span></span>
      <span class="gh-meta-author">
        ${renderSmallAvatar(card.avatarDataUri)}
        <span class="gh-author-login">${escapeHtml(card.author || 'ghost')}</span>
        <span>opened${card.createdAt ? ` on ${escapeHtml(card.createdAt)}` : ''}</span>
      </span>
    </div>
    ${renderLabels(card.labels)}
    ${renderMarkdownCard(card.body, card.firstImageUrl, card.firstImageDataUri)}
  </div>
  <div class="gh-footer">
    <div class="gh-footer-stats">${stats.join('')}</div>
    <div class="gh-footer-right">${escapeHtml(card.owner)}/${escapeHtml(card.repo)}#${escapeHtml(card.number)}</div>
  </div>`;
}

function buildPrBody(card) {
  let badgeCls = 'gh-state-open';
  let badgeIcon = 'git-pull-request';
  let badgeText = 'Open';
  let actionVerb = 'opened';

  if (card.merged) {
    badgeCls = 'gh-state-merged';
    badgeIcon = 'git-merge';
    badgeText = 'Merged';
    actionVerb = 'merged';
  } else if (card.state === 'closed') {
    badgeCls = 'gh-state-closed';
    badgeIcon = 'git-pull-request-closed';
    badgeText = 'Closed';
    actionVerb = 'closed';
  } else if (card.draft) {
    badgeCls = 'gh-state-draft';
    badgeIcon = 'git-pull-request-draft';
    badgeText = 'Draft';
  }

  const branchBar = (card.baseRef || card.headRef) ? `
    <div class="gh-pr-bar">
      <div class="gh-branches">
        ${octicon('git-branch', { size: 14 })}
        <span class="gh-branch-pill">${escapeHtml(card.baseRef || 'main')}</span>
        <span class="gh-branch-arrow">←</span>
        <span class="gh-branch-pill">${escapeHtml(card.headRef || 'head')}</span>
      </div>
      ${(card.additions !== undefined || card.deletions !== undefined) ? renderDiffstatHtml(card.additions, card.deletions) : ''}
    </div>` : '';

  const stats = [];
  if (card.commits !== undefined && card.commits !== null) {
    stats.push(`<span class="gh-stat">${octicon('git-commit', { size: 15 })}<strong>${formatCompactNumber(card.commits)}</strong><span>commits</span></span>`);
  }
  if (card.changedFiles !== undefined && card.changedFiles !== null) {
    stats.push(`<span class="gh-stat">${octicon('file-diff', { size: 15 })}<strong>${formatCompactNumber(card.changedFiles)}</strong><span>files changed</span></span>`);
  }
  stats.push(`<span class="gh-stat">${octicon('comment', { size: 15 })}<strong>${formatCompactNumber(card.comments)}</strong><span>comments</span></span>`);

  return `
  ${renderTopBar(card.owner, card.repo, 'Pull request', 'git-pull-request')}
  <div class="gh-main">
    <div class="gh-title">${renderInlineTitle(card.title)}<span class="gh-title-num">#${escapeHtml(card.number)}</span></div>
    <div class="gh-status-row">
      <span class="gh-state-badge ${badgeCls}">${octicon(badgeIcon, { size: 15, color: '#ffffff' })}<span>${badgeText}</span></span>
      <span class="gh-meta-author">
        ${renderSmallAvatar(card.avatarDataUri)}
        <span class="gh-author-login">${escapeHtml(card.author || 'ghost')}</span>
        <span>${actionVerb}${card.createdAt ? ` on ${escapeHtml(card.createdAt)}` : ''}</span>
      </span>
    </div>
    ${branchBar}
    ${renderLabels(card.labels)}
    ${renderMarkdownCard(card.body, card.firstImageUrl, card.firstImageDataUri)}
  </div>
  <div class="gh-footer">
    <div class="gh-footer-stats">${stats.join('')}</div>
    <div class="gh-footer-right">${escapeHtml(card.owner)}/${escapeHtml(card.repo)}#${escapeHtml(card.number)}</div>
  </div>`;
}

function buildReleaseBody(card) {
  let badge = '';
  if (card.prerelease) {
    badge = `<span class="gh-pill-outline gh-pill-warn">Pre-release</span>`;
  } else if (card.isLatest) {
    badge = `<span class="gh-pill-outline gh-pill-success-outline">Latest</span>`;
  }

  const stats = [
    `<span class="gh-stat">${octicon('tag', { size: 15 })}<strong>${escapeHtml(card.tagName || 'release')}</strong></span>`
  ];
  if (Number(card.assetsCount) > 0) {
    stats.push(`<span class="gh-stat">${octicon('package', { size: 15 })}<strong>${formatCompactNumber(card.assetsCount)}</strong><span>assets</span></span>`);
  }
  if (card.totalDownloads > 0) {
    stats.push(`<span class="gh-stat">${octicon('download', { size: 15 })}<strong>${formatCompactNumber(card.totalDownloads)}</strong><span>downloads</span></span>`);
  }
  const reactions = renderReactions(card.reactions);
  if (reactions) stats.push(reactions);

  return `
  ${renderTopBar(card.owner, card.repo, 'Release', 'tag')}
  <div class="gh-main">
    <div class="gh-repo-title-row">
      <div class="gh-title">${renderInlineTitle(card.title || card.tagName || 'Release')}</div>
      ${badge}
    </div>
    <div class="gh-status-row">
      <span class="gh-meta-author">
        ${renderSmallAvatar(card.avatarDataUri)}
        <span class="gh-author-login">${escapeHtml(card.author || card.owner)}</span>
        <span>released this${card.publishedAt ? ` on ${escapeHtml(card.publishedAt)}` : ''}</span>
      </span>
    </div>
    ${renderMarkdownCard(card.body, card.firstImageUrl, card.firstImageDataUri)}
  </div>
  <div class="gh-footer">
    <div class="gh-footer-stats">${stats.join('')}</div>
    <div class="gh-footer-right">${escapeHtml(card.owner)}/${escapeHtml(card.repo)}</div>
  </div>`;
}

function buildCommitBody(card) {
  const shortSha = String(card.sha || '').slice(0, 7);
  const verifiedBadge = card.verified
    ? `<span class="gh-pill-outline gh-pill-success-outline">${octicon('verified', { size: 13 })}<span>Verified</span></span>`
    : '';

  const descBox = card.messageBody
    ? `<div class="gh-commit-desc">${escapeHtml(card.messageBody)}</div>`
    : '';

  let filesHtml = '';
  if (Array.isArray(card.files) && card.files.length) {
    const rows = card.files.slice(0, 6).map(f => {
      const st = String(f.status || 'modified').toLowerCase();
      const letter = st === 'added' ? 'A' : st === 'removed' ? 'D' : st === 'renamed' ? 'R' : 'M';
      const cls = st === 'added' ? 'added' : st === 'removed' ? 'removed' : 'modified';
      return `
      <div class="gh-file-row">
        <div class="gh-file-left">
          <span class="gh-file-status ${cls}">${letter}</span>
          <span class="gh-file-name">${escapeHtml(f.filename)}</span>
        </div>
        <span class="gh-diffstat">
          <span class="gh-diff-add">+${formatCompactNumber(f.additions || 0)}</span>
          <span class="gh-diff-del">-${formatCompactNumber(f.deletions || 0)}</span>
        </span>
      </div>`;
    });
    if (card.files.length > 6) {
      rows.push(`<div class="gh-file-row" style="color:#656d76;justify-content:center">… and ${card.files.length - 6} more changed files</div>`);
    }
    filesHtml = `<div class="gh-files-list">${rows.join('')}</div>`;
  }

  return `
  ${renderTopBar(card.owner, card.repo, 'Commit', 'git-commit')}
  <div class="gh-main">
    <div class="gh-title">${renderInlineTitle(card.title || 'Commit')}</div>
    <div class="gh-status-row" style="justify-content:space-between">
      <span class="gh-meta-author">
        ${renderSmallAvatar(card.avatarDataUri)}
        <span class="gh-author-login">${escapeHtml(card.author || 'Author')}</span>
        <span>committed${card.committedAt ? ` on ${escapeHtml(card.committedAt)}` : ''}</span>
      </span>
      <span style="display:inline-flex;align-items:center;gap:6px">
        ${verifiedBadge}
        <span class="gh-sha-pill">${escapeHtml(shortSha)}</span>
      </span>
    </div>
    ${descBox}
    ${filesHtml}
  </div>
  <div class="gh-footer">
    <div class="gh-footer-stats">
      <span class="gh-stat">${octicon('file-diff', { size: 15 })}<strong>${formatCompactNumber(card.changedFiles || 0)}</strong><span>files changed</span></span>
      ${renderDiffstatHtml(card.additions || 0, card.deletions || 0)}
    </div>
    <div class="gh-footer-right">${escapeHtml(card.owner)}/${escapeHtml(card.repo)}@${escapeHtml(shortSha)}</div>
  </div>`;
}

function buildDiscussionBody(card) {
  const answeredBadge = card.answered
    ? `<span class="gh-state-badge gh-state-open">${octicon('issue-closed', { size: 15, color: '#ffffff' })}<span>Answered</span></span>`
    : `<span class="gh-state-badge gh-state-completed">${octicon('comment-discussion', { size: 15, color: '#ffffff' })}<span>${escapeHtml(card.category || 'Discussion')}</span></span>`;

  const stats = [
    `<span class="gh-stat">${octicon('arrow-up', { size: 15 })}<strong>${formatCompactNumber(card.upvotes || 0)}</strong><span>upvotes</span></span>`,
    `<span class="gh-stat">${octicon('comment', { size: 15 })}<strong>${formatCompactNumber(card.comments || 0)}</strong><span>comments</span></span>`
  ];

  return `
  ${renderTopBar(card.owner, card.repo, 'Discussion', 'comment-discussion')}
  <div class="gh-main">
    <div class="gh-title">${renderInlineTitle(card.title)}<span class="gh-title-num">#${escapeHtml(card.number)}</span></div>
    <div class="gh-status-row">
      ${answeredBadge}
      <span class="gh-meta-author">
        ${renderSmallAvatar(card.avatarDataUri)}
        <span class="gh-author-login">${escapeHtml(card.author || 'ghost')}</span>
        <span>started${card.createdAt ? ` on ${escapeHtml(card.createdAt)}` : ''}</span>
      </span>
    </div>
    ${renderLabels(card.labels)}
    ${renderMarkdownCard(card.body, card.firstImageUrl, card.firstImageDataUri)}
  </div>
  <div class="gh-footer">
    <div class="gh-footer-stats">${stats.join('')}</div>
    <div class="gh-footer-right">${escapeHtml(card.owner)}/${escapeHtml(card.repo)}#${escapeHtml(card.number)}</div>
  </div>`;
}

function buildCardHtml(card) {
  let inner = '';
  switch (card.type) {
    case 'issue': inner = buildIssueBody(card); break;
    case 'pr': inner = buildPrBody(card); break;
    case 'release': inner = buildReleaseBody(card); break;
    case 'commit': inner = buildCommitBody(card); break;
    case 'discussion': inner = buildDiscussionBody(card); break;
    case 'repo':
    default:
      inner = buildRepoBody(card);
      break;
  }

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>${PRIMER_CSS}</style>
</head>
<body>
<div id="github-card">${inner}</div>
<script>
  (function () {
    var box = document.getElementById('gh-md-box');
    if (box && box.scrollHeight > box.clientHeight + 6) {
      box.classList.add('is-clamped');
    }
    var card = document.getElementById('github-card');
    if (card) {
      var h = Math.ceil(card.getBoundingClientRect().height);
      card.style.height = h + 'px';
    }
  })();
</script>
</body>
</html>`;
}

async function renderCard(card, { executablePath } = {}) {
  const { chromium } = require('patchright-core');
  const html = buildCardHtml(card);
  const chromePath = executablePath || resolveChromeExecutable();
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ghcard-home-'));
  let browser = null;

  try {
    browser = await chromium.launch({
      executablePath: chromePath,
      headless: true,
      env: {
        ...process.env,
        HOME: tmpHome,
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/dev/null'
      },
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--disable-software-rasterizer',
        '--disable-extensions',
        '--disable-component-extensions-with-background-pages',
        '--disable-background-networking',
        '--no-first-run',
        '--no-zygote',
        '--in-process-gpu',
        '--renderer-process-limit=1',
        '--disable-site-isolation-trials',
        '--num-raster-threads=1',
        '--enable-features=NetworkServiceInProcess2',
        '--js-flags=--single-threaded',
        '--font-render-hinting=none'
      ]
    });

    const context = await browser.newContext({
      viewport: { width: 720, height: 600 },
      deviceScaleFactor: 2
    });
    const page = await context.newPage();

    // Block all external network fetches inside the renderer for speed & isolation
    await page.route('**/*', route => {
      const u = route.request().url();
      if (u.startsWith('about:') || u.startsWith('data:')) {
        return route.continue();
      }
      return route.abort();
    });

    await page.setContent(html, { waitUntil: 'load', timeout: 10000 });
    const png = await page.locator('#github-card').screenshot({ type: 'png' });
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    return { png, html, width, height };
  } finally {
    if (browser) {
      try { await browser.close(); } catch { /* ignore */ }
    }
    try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

module.exports = {
  formatCompactNumber,
  computeLabelStyle,
  computeDiffBlocks,
  computeLanguageBar,
  buildCardHtml,
  renderCard
};
