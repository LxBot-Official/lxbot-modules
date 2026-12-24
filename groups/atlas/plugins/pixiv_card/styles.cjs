'use strict';

const CARD_WIDTH = 720;

const CARD_CSS = `
* {
  box-sizing: border-box;
  margin: 0;
  padding: 0;
}

html, body {
  margin: 0;
  padding: 0;
  width: ${CARD_WIDTH}px;
  background: #ffffff;
  color: #182230;
  font-family: "Noto Sans CJK SC", "Noto Sans CJK JP", "Noto Sans CJK TC", "Noto Color Emoji", "DejaVu Sans", -apple-system, BlinkMacSystemFont, sans-serif;
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
}

:lang(ja) {
  font-family: "Noto Sans CJK JP", "Noto Sans CJK SC", "Noto Sans CJK TC", "Noto Color Emoji", "DejaVu Sans", -apple-system, BlinkMacSystemFont, sans-serif;
}

#pixiv-card {
  width: ${CARD_WIDTH}px;
  padding: 28px 28px 24px;
  background: #ffffff;
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.px-ico {
  display: inline-block;
  flex-shrink: 0;
  vertical-align: middle;
}

/* ==================== Artwork Visual Stage ==================== */
.px-media {
  position: relative;
  width: 100%;
  border-radius: 14px;
  overflow: hidden;
  background: #f4f6f9;
  border: 1px solid #e2e8f0;
}

.px-media--natural {
  line-height: 0;
}

.px-media--natural .px-artwork {
  width: 100%;
  height: auto;
  display: block;
}

/* Light gallery-matte contain mode for ultra-tall or ultra-wide artworks */
.px-media--framed {
  display: flex;
  align-items: center;
  justify-content: center;
  background: #f3f5f8;
  padding: 16px;
}

.px-media--framed-tall {
  height: 720px;
}

.px-media--framed-wide {
  height: 340px;
}

.px-media--framed .px-artwork {
  max-width: 100%;
  max-height: 100%;
  width: auto;
  height: auto;
  object-fit: contain;
  border-radius: 8px;
  border: 1px solid rgba(15, 23, 42, 0.08);
  box-shadow: 0 4px 16px rgba(15, 23, 42, 0.08);
  background: #ffffff;
}

/* Overlay Corner Badges (matches bilibili_card / twitter_card dark pills) */
.px-badge-tl {
  position: absolute;
  top: 12px;
  left: 12px;
  z-index: 4;
  display: flex;
  align-items: center;
  gap: 6px;
}

.px-badge-tr {
  position: absolute;
  top: 12px;
  right: 12px;
  z-index: 4;
  display: flex;
  align-items: center;
  gap: 6px;
}

.px-overlay-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 10px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.76);
  border: 1px solid rgba(255, 255, 255, 0.14);
  color: #ffffff;
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
  letter-spacing: 0.02em;
  font-variant-numeric: tabular-nums;
}

.px-overlay-pill--ai {
  color: #e0f2fe;
}

/* ==================== Restricted / R-18 Clean Light Notice Banner ==================== */
.px-restricted-stage {
  position: relative;
  width: 100%;
  padding: 20px 22px;
  border-radius: 14px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  overflow: hidden;
}

.px-restricted-stage--r18 {
  background-color: #fdf6f7;
  background-image: repeating-linear-gradient(
    -45deg,
    transparent,
    transparent 10px,
    rgba(225, 29, 72, 0.028) 10px,
    rgba(225, 29, 72, 0.028) 11px
  );
  border: 1px solid #f4d2d8;
}

.px-restricted-stage--r18g {
  background-color: #fcf4f4;
  background-image: repeating-linear-gradient(
    -45deg,
    transparent,
    transparent 10px,
    rgba(185, 28, 28, 0.032) 10px,
    rgba(185, 28, 28, 0.032) 11px
  );
  border: 1px solid #efc6c6;
}

.px-restricted-stage--limited {
  background-color: #f4f9ff;
  background-image: repeating-linear-gradient(
    -45deg,
    transparent,
    transparent 10px,
    rgba(0, 150, 250, 0.03) 10px,
    rgba(0, 150, 250, 0.03) 11px
  );
  border: 1px solid #d4e8fc;
}

.px-restricted-main {
  display: flex;
  align-items: center;
  gap: 15px;
  min-width: 0;
  flex: 1;
}

.px-restricted-icon {
  width: 44px;
  height: 44px;
  border-radius: 11px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
}

.px-restricted-stage--r18 .px-restricted-icon {
  background: #ffe4e8;
  color: #e11d48;
  border: 1px solid #fecdd3;
}

.px-restricted-stage--r18g .px-restricted-icon {
  background: #fee2e2;
  color: #b91c1c;
  border: 1px solid #fecaca;
}

.px-restricted-stage--limited .px-restricted-icon {
  background: #e0f2fe;
  color: #0284c7;
  border: 1px solid #bae6fd;
}

.px-restricted-copy {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

.px-restricted-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.px-restricted-badge {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 8px;
  border-radius: 6px;
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.04em;
  color: #ffffff;
  flex-shrink: 0;
}

.px-restricted-badge--r18 {
  background: #e11d48;
}

.px-restricted-badge--r18g {
  background: #b91c1c;
}

.px-restricted-badge--limited {
  background: #0096fa;
}

.px-restricted-title {
  font-size: 15.5px;
  font-weight: 700;
  color: #182230;
  line-height: 1.25;
}

.px-restricted-desc {
  font-size: 13px;
  line-height: 1.48;
  color: #5c6b7d;
}

.px-restricted-chips {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 6px;
  flex-shrink: 0;
  max-width: 240px;
}

.px-restricted-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 10px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.88);
  border: 1px solid rgba(15, 23, 42, 0.09);
  color: #475569;
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

/* ==================== Card Body ==================== */
.px-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

/* Author + Single-Line Meta Row (mirrors bilibili_card cadence) */
.px-author-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 20px;
}

.px-author-left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex: 1;
}

.px-avatar {
  width: 34px;
  height: 34px;
  border-radius: 50%;
  object-fit: cover;
  flex-shrink: 0;
  border: 1px solid #e2e8f0;
  background: #f4f7fb;
}

.px-avatar-fallback {
  width: 34px;
  height: 34px;
  border-radius: 50%;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 14.5px;
  font-weight: 700;
  color: #0082d9;
  background: #eaf5ff;
  border: 1px solid #cce6fd;
}

.px-author-identity {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
  flex: 1;
}

.px-author-name {
  font-size: 15.5px;
  font-weight: 700;
  color: #26364a;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}

.px-author-uid {
  font-size: 12.5px;
  font-weight: 500;
  color: #94a3b8;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  flex-shrink: 0;
}

.px-meta-right {
  font-size: 13px;
  color: #8694a6;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  flex-shrink: 0;
}

.px-meta-sep {
  margin: 0 6px;
  color: #cbd5e1;
}

/* Title & Description Block */
.px-text-block {
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.px-title {
  font-size: 22.5px;
  font-weight: 700;
  line-height: 1.36;
  letter-spacing: -0.01em;
  color: #182230;
  word-break: break-word;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.px-desc {
  font-size: 14.5px;
  line-height: 1.58;
  color: #64748b;
  word-break: break-word;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

/* Tag Capsules (calm slate-tinted pills with subtle Pixiv blue # prefix) */
.px-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
  margin-top: 2px;
}

.px-tag {
  display: inline-flex;
  align-items: center;
  padding: 4px 10px;
  border-radius: 999px;
  background: #f4f7fb;
  border: 1px solid #e6edf5;
  color: #334155;
  font-size: 12.5px;
  font-weight: 500;
  line-height: 1.25;
  max-width: 300px;
}

.px-tag-hash {
  color: #0096fa;
  margin-right: 1.5px;
  font-weight: 600;
}

.px-tag-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.px-tag-zh {
  margin-left: 6px;
  padding-left: 6px;
  border-left: 1px solid #d8e2ee;
  color: #7c8b9e;
  font-size: 12px;
  font-weight: 400;
  white-space: nowrap;
}

.px-tag--restricted {
  background: #fff1f2;
  border-color: #fecdd3;
  color: #e11d48;
  font-weight: 600;
}

.px-tag--restricted .px-tag-hash {
  color: #f43f5e;
}

.px-tag--more {
  background: #f8fafc;
  border-color: #e6edf5;
  color: #7c8b9e;
  font-variant-numeric: tabular-nums;
}

/* ==================== Footer Stats & Brand Pill ==================== */
.px-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding-top: 16px;
  border-top: 1.5px solid #eaf0f5;
}

.px-stats {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 20px;
}

.px-stat {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13.5px;
  color: #8694a6;
  font-variant-numeric: tabular-nums;
}

.px-stat .px-ico {
  color: #8694a6;
}

.px-stat strong {
  color: #5c6b7d;
  font-weight: 700;
}

.px-brand {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 11px 0 7px;
  border-radius: 999px;
  background: #f4f7fb;
  border: 1px solid #e6edf5;
  flex-shrink: 0;
}

.px-brand-mark {
  width: 18px;
  height: 18px;
  border-radius: 5px;
  background: #0096fa;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.px-brand-name {
  font-size: 12.5px;
  font-weight: 700;
  color: #0096fa;
  letter-spacing: 0.01em;
}

.px-brand-sep {
  color: #cbd5e1;
  font-size: 12px;
}

.px-brand-id {
  font-size: 12px;
  font-weight: 600;
  color: #7c8b9e;
  font-variant-numeric: tabular-nums;
}
`;

module.exports = {
  CARD_WIDTH,
  CARD_CSS
};
