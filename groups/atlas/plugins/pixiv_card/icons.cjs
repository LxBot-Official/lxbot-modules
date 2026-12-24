'use strict';

function svgIcon(body, { size = 16, className = 'px-ico', viewBox = '0 0 24 24', strokeWidth = 1.9, filled = false } = {}) {
  const fillAttr = filled ? 'currentColor' : 'none';
  const strokeAttr = filled ? 'none' : 'currentColor';
  return `<svg class="${className}" width="${size}" height="${size}" viewBox="${viewBox}" fill="${fillAttr}" stroke="${strokeAttr}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

const ICONS = {
  // Multi-page stacked layers icon
  layers: opts => svgIcon(
    '<rect x="7" y="7" width="13" height="13" rx="2.2"/><path d="M17 7V5.2A2.2 2.2 0 0 0 14.8 3H5.2A2.2 2.2 0 0 0 3 5.2v9.6A2.2 2.2 0 0 0 5.2 17H7"/>',
    { size: 13.5, strokeWidth: 2, ...opts }
  ),

  // Bookmark / Heart (Pixiv bookmark is a heart)
  heart: opts => svgIcon(
    '<path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/>',
    { size: 15.5, strokeWidth: 1.9, ...opts }
  ),

  // Like (Thumbs up)
  like: opts => svgIcon(
    '<path d="M7 10v12"/><path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z"/>',
    { size: 15.5, strokeWidth: 1.9, ...opts }
  ),

  // Views (Eye)
  eye: opts => svgIcon(
    '<path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/><circle cx="12" cy="12" r="3"/>',
    { size: 15.5, strokeWidth: 1.9, ...opts }
  ),

  // Hidden preview (Eye-off for R-18)
  eyeOff: opts => svgIcon(
    '<path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49"/><path d="M14.084 14.158a3 3 0 0 1-4.242-4.242"/><path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143"/><path d="m2 2 20 20"/>',
    { size: 21, strokeWidth: 1.9, ...opts }
  ),

  // Comments
  comment: opts => svgIcon(
    '<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/>',
    { size: 15, strokeWidth: 1.9, ...opts }
  ),

  // Shield alert (for R-18G)
  shieldAlert: opts => svgIcon(
    '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="M12 8v4"/><path d="M12 16h.01"/>',
    { size: 21, strokeWidth: 1.9, ...opts }
  ),

  // Lock (for login-only / private)
  lock: opts => svgIcon(
    '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
    { size: 20, strokeWidth: 1.9, ...opts }
  ),

  // Sparkles (for AI badge)
  sparkles: opts => svgIcon(
    '<path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/>',
    { size: 12, strokeWidth: 2, ...opts }
  ),

  // Play (for Ugoira animation)
  play: opts => svgIcon(
    '<polygon points="6 3 20 12 6 21 6 3"/>',
    { size: 11, filled: true, ...opts }
  ),

  // Flat Pixiv monogram mark (crisp white P on solid #0096FA rounded square, zero drop-shadow)
  pixivMark: () => (
    '<span class="px-brand-mark" aria-hidden="true">' +
    '<svg width="11" height="11" viewBox="0 0 24 24" fill="none">' +
    '<path d="M6.8 20.5V4.8h6c3.8 0 6.5 2.3 6.5 5.6 0 3.3-2.7 5.6-6.5 5.6h-2.7v4.5H6.8zm3.3-7.4h2.5c2 0 3.3-1 3.3-2.7s-1.3-2.7-3.3-2.7h-2.5v5.4z" fill="#ffffff"/>' +
    '</svg></span>'
  )
};

function icon(name, opts) {
  const fn = ICONS[name];
  return fn ? fn(opts) : '';
}

module.exports = {
  icon,
  ICONS
};
