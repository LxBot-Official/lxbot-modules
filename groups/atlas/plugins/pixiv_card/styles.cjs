'use strict';

const CARD_WIDTH = 640;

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
  color: #0f172a;
  font-family: "Noto Sans CJK SC", "Noto Sans CJK JP", "Noto Sans CJK TC", "Noto Color Emoji", "DejaVu Sans", -apple-system, BlinkMacSystemFont, sans-serif;
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
}

#pixiv-card {
  width: ${CARD_WIDTH}px;
  background: #ffffff;
  display: flex;
  flex-direction: column;
  overflow: hidden;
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
  background: #f1f5f9;
  overflow: hidden;
  border-bottom: 1px solid rgba(15, 23, 42, 0.06);
}

.px-media--natural {
  line-height: 0;
}

.px-media--natural .px-artwork {
  width: 100%;
  height: auto;
  display: block;
}

/* Framed contain mode for ultra-tall or ultra-wide artworks */
.px-media--framed {
  display: flex;
  align-items: center;
  justify-content: center;
  background: #0f172a;
}

.px-media--framed-tall {
  height: 740px;
}

.px-media--framed-wide {
  height: 360px;
}

.px-media-backdrop {
  position: absolute;
  inset: -24px;
  width: calc(100% + 48px);
  height: calc(100% + 48px);
  object-fit: cover;
  filter: blur(26px) saturate(1.25) brightness(0.75);
  transform: scale(1.08);
  opacity: 0.92;
}

.px-media-veil {
  position: absolute;
  inset: 0;
  background: radial-gradient(circle at 50% 45%, rgba(15, 23, 42, 0.08), rgba(15, 23, 42, 0.42));
}

.px-media--framed .px-artwork {
  position: relative;
  z-index: 2;
  max-width: calc(100% - 36px);
  max-height: calc(100% - 32px);
  width: auto;
  height: auto;
  object-fit: contain;
  border-radius: 10px;
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.42), 0 0 0 1px rgba(255, 255, 255, 0.14);
}

/* Overlay Corner Badges */
.px-badge-tl {
  position: absolute;
  top: 14px;
  left: 14px;
  z-index: 5;
  display: flex;
  align-items: center;
  gap: 6px;
}

.px-badge-tr {
  position: absolute;
  top: 14px;
  right: 14px;
  z-index: 5;
  display: flex;
  align-items: center;
  gap: 6px;
}

.px-glass-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 11px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.72);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  border: 1px solid rgba(255, 255, 255, 0.2);
  color: #ffffff;
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.1;
  letter-spacing: 0.02em;
  font-variant-numeric: tabular-nums;
  box-shadow: 0 4px 14px rgba(15, 23, 42, 0.22);
}

.px-glass-pill--ai {
  background: rgba(15, 23, 42, 0.68);
  color: #e0f2fe;
}

/* ==================== Restricted / R-18 Frosted Stage ==================== */
.px-restricted-stage {
  position: relative;
  width: 100%;
  height: 296px;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  border-bottom: 1px solid rgba(15, 23, 42, 0.08);
}

.px-restricted-stage--r18 {
  background:
    radial-gradient(circle at 18% 22%, rgba(244, 63, 94, 0.42), transparent 52%),
    radial-gradient(circle at 84% 26%, rgba(168, 85, 247, 0.34), transparent 54%),
    radial-gradient(circle at 52% 96%, rgba(0, 150, 250, 0.24), transparent 58%),
    linear-gradient(135deg, #0f172a 0%, #1c162b 52%, #131b2e 100%);
}

.px-restricted-stage--r18g {
  background:
    radial-gradient(circle at 20% 24%, rgba(220, 38, 38, 0.44), transparent 52%),
    radial-gradient(circle at 82% 28%, rgba(217, 119, 6, 0.28), transparent 52%),
    radial-gradient(circle at 50% 96%, rgba(127, 29, 29, 0.34), transparent 58%),
    linear-gradient(135deg, #161015 0%, #241319 52%, #16141f 100%);
}

.px-restricted-stage--limited {
  background:
    radial-gradient(circle at 18% 24%, rgba(0, 150, 250, 0.44), transparent 52%),
    radial-gradient(circle at 84% 72%, rgba(56, 189, 248, 0.30), transparent 52%),
    radial-gradient(circle at 50% 0%, rgba(99, 102, 241, 0.22), transparent 50%),
    linear-gradient(135deg, #0b192c 0%, #0f2947 55%, #0c1f38 100%);
}

.px-restricted-orb {
  position: absolute;
  border-radius: 50%;
  pointer-events: none;
  border: 1px solid rgba(255, 255, 255, 0.08);
}

.px-restricted-orb--1 {
  width: 340px;
  height: 340px;
  top: -120px;
  left: -80px;
  background: radial-gradient(circle, rgba(255, 255, 255, 0.06), transparent 70%);
}

.px-restricted-orb--2 {
  width: 280px;
  height: 280px;
  bottom: -110px;
  right: -60px;
  background: radial-gradient(circle, rgba(255, 255, 255, 0.05), transparent 70%);
}

.px-restricted-panel {
  position: relative;
  z-index: 3;
  max-width: 496px;
  padding: 24px 32px;
  border-radius: 20px;
  background: rgba(255, 255, 255, 0.09);
  backdrop-filter: blur(20px);
  -webkit-backdrop-filter: blur(20px);
  border: 1px solid rgba(255, 255, 255, 0.18);
  box-shadow: 0 20px 44px rgba(0, 0, 0, 0.30), inset 0 1px 0 rgba(255, 255, 255, 0.14);
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 11px;
}

.px-restricted-head {
  display: inline-flex;
  align-items: center;
  gap: 10px;
}

.px-restricted-icon {
  width: 36px;
  height: 36px;
  border-radius: 12px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #ffffff;
  background: rgba(255, 255, 255, 0.12);
  border: 1px solid rgba(255, 255, 255, 0.2);
}

.px-restricted-badge {
  display: inline-flex;
  align-items: center;
  padding: 5px 15px;
  border-radius: 999px;
  font-size: 14px;
  font-weight: 800;
  letter-spacing: 0.06em;
  color: #ffffff;
  box-shadow: 0 6px 16px rgba(0, 0, 0, 0.22);
}

.px-restricted-badge--r18 {
  background: linear-gradient(135deg, #f43f5e 0%, #e11d48 100%);
}

.px-restricted-badge--r18g {
  background: linear-gradient(135deg, #dc2626 0%, #991b1b 100%);
}

.px-restricted-badge--limited {
  background: linear-gradient(135deg, #0096fa 0%, #0284c7 100%);
}

.px-restricted-title {
  font-size: 16.5px;
  font-weight: 700;
  color: #ffffff;
  letter-spacing: 0.01em;
}

.px-restricted-desc {
  font-size: 13px;
  line-height: 1.55;
  color: rgba(241, 245, 249, 0.80);
  max-width: 420px;
}

/* ==================== Card Body ==================== */
.px-body {
  padding: 20px 26px 18px;
  background: #ffffff;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.px-title-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}

.px-title {
  font-size: 21px;
  font-weight: 700;
  line-height: 1.38;
  color: #0f172a;
  word-break: break-word;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  flex: 1;
  min-width: 0;
}

.px-inline-badge {
  flex-shrink: 0;
  margin-top: 3px;
  padding: 3px 9px;
  border-radius: 6px;
  font-size: 11.5px;
  font-weight: 700;
  letter-spacing: 0.04em;
}

.px-inline-badge--r18 {
  background: #fff1f2;
  color: #e11d48;
  border: 1px solid #fecdd3;
}

.px-inline-badge--r18g {
  background: #fef2f2;
  color: #b91c1c;
  border: 1px solid #fecaca;
}

.px-inline-badge--limited {
  background: #f0f9ff;
  color: #0284c7;
  border: 1px solid #bae6fd;
}

/* Author + Meta Row */
.px-author-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.px-author-left {
  display: flex;
  align-items: center;
  gap: 11px;
  min-width: 0;
  flex: 1;
}

.px-avatar {
  width: 38px;
  height: 38px;
  border-radius: 50%;
  object-fit: cover;
  flex-shrink: 0;
  border: 1px solid rgba(15, 23, 42, 0.08);
  background: #f1f5f9;
}

.px-avatar-fallback {
  width: 38px;
  height: 38px;
  border-radius: 50%;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 16px;
  font-weight: 700;
  color: #ffffff;
  background: linear-gradient(135deg, #0096fa 0%, #38bdf8 100%);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.25);
}

.px-author-info {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: 2px;
}

.px-author-name {
  font-size: 15px;
  font-weight: 600;
  color: #1e293b;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.px-author-uid {
  font-size: 12px;
  color: #94a3b8;
  font-variant-numeric: tabular-nums;
}

.px-meta-right {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 3px;
  flex-shrink: 0;
  font-size: 12px;
  color: #64748b;
  font-variant-numeric: tabular-nums;
}

.px-meta-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.px-meta-item .px-ico {
  color: #94a3b8;
}

/* Description Quote */
.px-desc {
  padding: 2px 0 2px 11px;
  border-left: 3px solid #7dd3fc;
  font-size: 13.5px;
  line-height: 1.56;
  color: #475569;
  word-break: break-word;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

/* Tag Capsules */
.px-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
}

.px-tag {
  display: inline-flex;
  align-items: center;
  padding: 4px 10px;
  border-radius: 999px;
  background: #f0f9ff;
  border: 1px solid #ccebff;
  color: #0369a1;
  font-size: 12.5px;
  font-weight: 500;
  line-height: 1.25;
  max-width: 280px;
}

.px-tag-hash {
  color: #0096fa;
  opacity: 0.72;
  margin-right: 1px;
  font-weight: 600;
}

.px-tag-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.px-tag-zh {
  margin-left: 5px;
  padding-left: 5px;
  border-left: 1px solid rgba(2, 132, 199, 0.24);
  color: #0284c7;
  opacity: 0.82;
  font-size: 11.5px;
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
  border-color: #e2e8f0;
  color: #64748b;
  font-variant-numeric: tabular-nums;
}

/* ==================== Footer Stats & Brand ==================== */
.px-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 13px 26px;
  background: #f8fafc;
  border-top: 1px solid #edf2f7;
}

.px-stats {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 16px;
}

.px-stat {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 13.5px;
  color: #64748b;
  font-variant-numeric: tabular-nums;
}

.px-stat strong {
  color: #1e293b;
  font-weight: 700;
}

.px-stat--bookmark .px-ico {
  color: #f43f5e;
}

.px-stat--like .px-ico {
  color: #0096fa;
}

.px-stat--view .px-ico,
.px-stat--comment .px-ico {
  color: #64748b;
}

.px-brand {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  flex-shrink: 0;
}

.px-brand-mark {
  width: 21px;
  height: 21px;
  border-radius: 6px;
  background: linear-gradient(135deg, #0096fa 0%, #007ee5 100%);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-shadow: 0 2px 6px rgba(0, 150, 250, 0.28);
}

.px-brand-name {
  font-size: 13.5px;
  font-weight: 800;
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
  color: #64748b;
  font-variant-numeric: tabular-nums;
}
`;

module.exports = {
  CARD_WIDTH,
  CARD_CSS
};
