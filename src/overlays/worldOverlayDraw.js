/**
 * @module worldOverlayDraw
 * @description Canvas2D painters for the shared world overlay. Pure metrics and
 * placement geometry live in worldOverlayMetrics.js.
 */

import {
  WORLD_OVERLAY_STYLE,
  WORLD_OVERLAY_CARD_METRICS,
} from './worldOverlayTokens.js';
import {
  roundedRectPath,
  trackDisplayText,
} from './worldOverlayMetrics.js';
export {
  destroyWorldOverlayDraw,
  distanceFade,
  distanceScale,
  altitudeScale,
  altitudeFade,
  measureOverlayEntry,
  placementVariants,
} from './worldOverlayMetrics.js';

function drawLeader(
  ctx,
  placement,
  accent,
  progress = 1,
  width = 1,
  style = 'straight',
) {
  const reveal = Math.max(0, Math.min(1, Number(progress) || 0));
  if (reveal <= 0) return;
  ctx.strokeStyle = accent || WORLD_OVERLAY_STYLE.leader;
  // Leaders are screen-space strokes. Card content may be painted inside an
  // altitude/distance scale transform, so counter-scale the canvas width to
  // retain the shipped one-CSS-pixel leader at every card size.
  ctx.lineWidth = width / (placement.paintScale || 1);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  let startX = placement.leadFromX;
  let startY = placement.leadFromY;
  if (placement.leaderOffset !== 0) {
    if (placement.corner === 'above' || placement.corner === 'below') {
      startY += placement.leaderOffset;
    } else {
      startX += placement.leaderOffset;
    }
  }
  ctx.beginPath();
  ctx.moveTo(startX, startY);
  if (
    style === 'elbow' &&
    (placement.corner === 'left' || placement.corner === 'right')
  ) {
    const elbowY =
      placement.rect.y + Math.min(Math.max(12, placement.rect.h * 0.12), 26);
    const verticalLength = Math.abs(elbowY - startY);
    const horizontalLength = Math.abs(placement.leadToX - startX);
    const totalLength = verticalLength + horizontalLength;
    const visibleLength = totalLength * reveal;
    if (visibleLength <= verticalLength && verticalLength > 0) {
      const direction = Math.sign(elbowY - startY);
      ctx.lineTo(startX, startY + visibleLength * direction);
    } else {
      ctx.lineTo(startX, elbowY);
      const remaining = Math.max(0, visibleLength - verticalLength);
      const direction = Math.sign(placement.leadToX - startX);
      ctx.lineTo(
        startX + Math.min(horizontalLength, remaining) * direction,
        elbowY,
      );
    }
    ctx.stroke();
    return;
  }
  ctx.lineTo(
    startX + (placement.leadToX - startX) * reveal,
    startY + (placement.leadToY - startY) * reveal,
  );
  ctx.stroke();
}

function drawAnchorDot(ctx, entry, placement) {
  if (!entry.anchorDot) return;
  const paintScale = placement.paintScale || 1;
  const radius = WORLD_OVERLAY_STYLE.anchorDotRadius / paintScale;
  ctx.beginPath();
  ctx.arc(placement.anchorX, placement.anchorY, radius, 0, Math.PI * 2);
  ctx.fillStyle = entry.accent || WORLD_OVERLAY_STYLE.accent;
  ctx.fill();
  ctx.strokeStyle = WORLD_OVERLAY_STYLE.anchorDotStroke;
  ctx.lineWidth = WORLD_OVERLAY_STYLE.anchorDotStrokeWidth / paintScale;
  ctx.stroke();
}

function drawCardChrome(
  ctx,
  entry,
  placement,
  selected = false,
  drawLeaderLine = true,
) {
  const { x, y, w, h } = placement.rect;
  const accent = entry.accent || WORLD_OVERLAY_STYLE.accent;
  if (drawLeaderLine)
    drawLeader(ctx, placement, accent, 1, 1, entry.leaderStyle);
  ctx.beginPath();
  roundedRectPath(ctx, x, y, w, h);
  ctx.fillStyle = selected
    ? WORLD_OVERLAY_STYLE.selectedBackground
    : WORLD_OVERLAY_STYLE.background;
  ctx.fill();
  ctx.strokeStyle = selected
    ? WORLD_OVERLAY_STYLE.selectedBorder
    : WORLD_OVERLAY_STYLE.border;
  ctx.lineWidth = selected ? 1.25 : 1;
  ctx.stroke();
  ctx.fillStyle = accent;
  ctx.fillRect(x, y + 3, selected ? 3 : 2, Math.max(1, h - 6));
}

function drawCardText(ctx, entry, placement, selected = false, topOffset = 0) {
  const details = Array.isArray(entry.details) ? entry.details : [];
  const x =
    placement.rect.x +
    (selected
      ? WORLD_OVERLAY_CARD_METRICS.selectedPadX
      : WORLD_OVERLAY_CARD_METRICS.cardPadX);
  let y =
    placement.rect.y +
    (selected
      ? WORLD_OVERLAY_CARD_METRICS.selectedPadY
      : WORLD_OVERLAY_CARD_METRICS.cardPadY) +
    topOffset;
  ctx.fillStyle = WORLD_OVERLAY_STYLE.title;
  ctx.font = selected
    ? WORLD_OVERLAY_STYLE.fontSelected
    : WORLD_OVERLAY_STYLE.fontTitle;
  ctx.textBaseline = 'top';
  ctx.fillText(String(entry.title || ''), x, y);
  y += selected
    ? WORLD_OVERLAY_CARD_METRICS.selectedTitleH
    : WORLD_OVERLAY_CARD_METRICS.cardTitleH;
  ctx.fillStyle = WORLD_OVERLAY_STYLE.detail;
  ctx.font = WORLD_OVERLAY_STYLE.fontDetail;
  for (let i = 0; i < details.length; i++) {
    ctx.fillText(String(details[i]), x, y);
    y += selected
      ? WORLD_OVERLAY_CARD_METRICS.selectedLineH
      : WORLD_OVERLAY_CARD_METRICS.cardLineH;
  }
}

function colorWithAlpha(color, alpha) {
  const text = String(color || WORLD_OVERLAY_STYLE.accent).trim();
  const triplet = text.match(/^(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})$/);
  if (triplet)
    return `rgba(${triplet[1]}, ${triplet[2]}, ${triplet[3]}, ${alpha})`;
  const hex = text.match(/^#([0-9a-f]{6})$/i);
  if (hex) {
    const value = Number.parseInt(hex[1], 16);
    return `rgba(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}, ${alpha})`;
  }
  return text;
}

function tacticalAccentColors(entry) {
  const accent = entry.accent || WORLD_OVERLAY_STYLE.accent;
  let colors = entry._overlayTacticalAccentColors;
  if (!colors || colors.accent !== accent) {
    colors = {
      accent,
      leader: colorWithAlpha(accent, 0.65),
      border: colorWithAlpha(accent, 0.85),
      rule: colorWithAlpha(accent, 0.95),
    };
    entry._overlayTacticalAccentColors = colors;
  }
  return colors;
}

function animationLinearProgress(entry, timestamp) {
  const duration = Math.max(0, Number(entry?.leaderAnimationMs) || 0);
  if (!duration) return 1;
  const startedAt = Number(entry?.leaderAnimationStartedAt);
  if (!Number.isFinite(startedAt)) return 1;
  return Math.max(0, Math.min(1, (timestamp - startedAt) / duration));
}

function leaderDrawRatio(entry) {
  const ratio = Number(entry?.leaderDrawRatio);
  return Number.isFinite(ratio) ? Math.max(0.1, Math.min(0.9, ratio)) : 0.68;
}

function leaderRevealProgress(
  entry,
  timestamp = globalThis.performance?.now?.() ?? Date.now(),
) {
  const linear = Math.min(
    1,
    animationLinearProgress(entry, timestamp) / leaderDrawRatio(entry),
  );
  return 1 - Math.pow(1 - linear, 3);
}

function tacticalCardRevealAlpha(
  entry,
  timestamp = globalThis.performance?.now?.() ?? Date.now(),
) {
  if (!(Math.max(0, Number(entry?.leaderAnimationMs) || 0) > 0)) return 1;
  const start = leaderDrawRatio(entry);
  const linear = Math.max(
    0,
    Math.min(
      1,
      (animationLinearProgress(entry, timestamp) - start) /
        Math.max(0.1, 1 - start),
    ),
  );
  return linear * linear * (3 - 2 * linear);
}

function drawTacticalLeader(ctx, entry, placement, accent, timestamp) {
  ctx.strokeStyle = accent;
  ctx.lineWidth =
    (entry.leaderStyle === 'elbow' ? 1.5 : 1) / (placement.paintScale || 1);
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.beginPath();
  if (
    entry.leaderStyle !== 'elbow' ||
    (placement.corner !== 'above' && placement.corner !== 'below')
  ) {
    if (placement.leaderOffset === 0) {
      ctx.moveTo(placement.leadFromX, placement.leadFromY);
    } else if (placement.corner === 'above' || placement.corner === 'below') {
      ctx.moveTo(
        placement.leadFromX,
        placement.leadFromY + placement.leaderOffset,
      );
    } else {
      ctx.moveTo(
        placement.leadFromX + placement.leaderOffset,
        placement.leadFromY,
      );
    }
    ctx.lineTo(placement.leadToX, placement.leadToY);
    ctx.stroke();
    return;
  }

  const { x, y, w, h } = placement.rect;
  const cardX = x + Math.max(18, Math.min(w - 18, w * 0.22));
  const cardY = placement.corner === 'above' ? y + h : y;
  const anchorRadius = Math.abs(placement.leaderOffset);
  const anchorX = placement.leadFromX - anchorRadius;
  const anchorY = placement.leadFromY;
  const horizontalLength = Math.abs(anchorX - cardX);
  const verticalLength = Math.abs(anchorY - cardY);
  let remaining =
    leaderRevealProgress(entry, timestamp) *
    (horizontalLength + verticalLength);
  ctx.moveTo(anchorX, anchorY);
  if (remaining <= horizontalLength) {
    const direction = Math.sign(cardX - anchorX) || -1;
    ctx.lineTo(anchorX + direction * remaining, anchorY);
  } else {
    ctx.lineTo(cardX, anchorY);
    remaining -= horizontalLength;
    const direction = Math.sign(cardY - anchorY) || -1;
    ctx.lineTo(
      cardX,
      anchorY + direction * Math.min(verticalLength, remaining),
    );
  }
  ctx.stroke();
}

/** Paint the legacy FIRMS/vessel tactical card inside the shared host. */
function paintTacticalCard(ctx, entry, placement, alpha = 1) {
  const selected = entry.selected || entry.variant === 'selected';
  const details = Array.isArray(entry.details) ? entry.details : [];
  const layout = entry._overlayLayout || {};
  const { x, y, w, h } = placement.rect;
  const accentColors = tacticalAccentColors(entry);
  const animationTimestamp = globalThis.performance?.now?.() ?? Date.now();
  ctx.save();
  ctx.globalAlpha = alpha;

  drawTacticalLeader(
    ctx,
    entry,
    placement,
    entry.leaderStyle === 'elbow'
      ? colorWithAlpha(entry.accent, 0.95)
      : accentColors.leader,
    animationTimestamp,
  );

  ctx.globalAlpha = alpha * tacticalCardRevealAlpha(entry, animationTimestamp);

  ctx.beginPath();
  roundedRectPath(ctx, x, y, w, h, 4);
  ctx.fillStyle = WORLD_OVERLAY_STYLE.background;
  ctx.fill();
  if (selected) {
    ctx.beginPath();
    roundedRectPath(ctx, x + 0.5, y + 0.5, w - 1, h - 1, 4);
    ctx.strokeStyle = accentColors.border;
    ctx.lineWidth = 1;
    ctx.stroke();
  }
  ctx.beginPath();
  roundedRectPath(ctx, x, y, w, 2, 1);
  ctx.fillStyle = accentColors.rule;
  ctx.fill();

  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = WORLD_OVERLAY_STYLE.title;
  ctx.font = selected
    ? WORLD_OVERLAY_STYLE.fontSelected
    : WORLD_OVERLAY_STYLE.fontTitle;
  const titleBaseline = y + layout.padY + layout.titleH - 2;
  // P0-5：tactical 卡片同样消费 titleSegments（左对齐逐段绘制，dim 段降 alpha）。
  const tacticalSegments = Array.isArray(entry.titleSegments)
    ? entry.titleSegments
    : null;
  if (tacticalSegments && tacticalSegments.length) {
    const baseAlpha = ctx.globalAlpha;
    let cursor = x + layout.padX;
    for (const seg of tacticalSegments) {
      ctx.globalAlpha = baseAlpha * (seg.dim ? 0.45 : 1);
      ctx.fillText(String(seg.text), cursor, titleBaseline);
      cursor += ctx.measureText(String(seg.text)).width;
    }
    ctx.globalAlpha = baseAlpha;
  } else {
    ctx.fillText(String(entry.title || ''), x + layout.padX, titleBaseline);
  }
  ctx.fillStyle = WORLD_OVERLAY_STYLE.detail;
  ctx.font = WORLD_OVERLAY_STYLE.fontDetail;
  for (let i = 0; i < details.length; i++) {
    ctx.fillText(
      String(details[i]),
      x + layout.padX,
      titleBaseline + (i + 1) * layout.lineH,
    );
  }
  ctx.restore();
  return placement.rect;
}

/** Paint a compact ambient label. */
function paintLabel(ctx, entry, placement, alpha = 1) {
  ctx.save();
  ctx.globalAlpha = alpha;
  drawCardChrome(ctx, entry, placement, false);
  ctx.fillStyle = WORLD_OVERLAY_STYLE.title;
  ctx.font = WORLD_OVERLAY_STYLE.fontLabel;
  ctx.textBaseline = 'top';
  ctx.fillText(
    String(entry.title || ''),
    placement.rect.x + WORLD_OVERLAY_CARD_METRICS.labelPadX,
    placement.rect.y + WORLD_OVERLAY_CARD_METRICS.labelPadY,
  );
  ctx.restore();
  return placement.rect;
}

/** Paint a compact track label with optional inline detail. */
function paintTrack(ctx, entry, placement, alpha = 1) {
  ctx.save();
  ctx.globalAlpha = alpha;
  drawCardChrome(ctx, entry, placement, false);
  ctx.fillStyle = WORLD_OVERLAY_STYLE.title;
  ctx.font = WORLD_OVERLAY_STYLE.fontTrack;
  ctx.textBaseline = 'top';
  ctx.fillText(
    trackDisplayText(entry),
    placement.rect.x + WORLD_OVERLAY_CARD_METRICS.labelPadX,
    placement.rect.y + WORLD_OVERLAY_CARD_METRICS.labelPadY,
  );
  ctx.restore();
  return placement.rect;
}

/** Paint a standard detail card, with an opt-in staged anchor/leader reveal. */
function paintCard(
  ctx,
  entry,
  placement,
  alpha = 1,
  leaderProgress = 1,
  contentAlpha = 1,
) {
  ctx.save();
  ctx.globalAlpha = alpha;
  if (entry.anchorDot) {
    drawLeader(
      ctx,
      placement,
      entry.accent || WORLD_OVERLAY_STYLE.accent,
      leaderProgress,
      WORLD_OVERLAY_STYLE.leaderWidth,
      entry.leaderStyle,
    );
    drawAnchorDot(ctx, entry, placement);
    ctx.globalAlpha =
      alpha * Math.max(0, Math.min(1, Number(contentAlpha) || 0));
    drawCardChrome(ctx, entry, placement, false, false);
  } else {
    drawCardChrome(ctx, entry, placement, false);
  }
  drawCardText(ctx, entry, placement, false);
  ctx.restore();
  return placement.rect;
}

/** Paint a thumbnail card. The image slot remains source-owned. */
function paintThumbnail(
  ctx,
  entry,
  placement,
  alpha = 1,
  leaderProgress = 1,
  contentAlpha = 1,
) {
  const layout = entry._overlayLayout || {};
  const { x, y, w, h } = placement.rect;
  const padX = Number.isFinite(layout.padX) ? layout.padX : 4;
  const padY = Number.isFinite(layout.padY) ? layout.padY : 4;
  const thumbW = layout.thumbW || Number(entry.thumbnailWidth) || 96;
  const thumbH = layout.thumbH || Number(entry.thumbnailHeight) || 54;
  const titleH = Number.isFinite(layout.titleH) ? layout.titleH : 13;
  const image = entry.image?.frame ?? entry.image;
  ctx.save();
  ctx.globalAlpha = alpha;

  drawLeader(
    ctx,
    placement,
    entry.thumbnailLeaderColor || WORLD_OVERLAY_STYLE.leader,
    leaderProgress,
    entry.anchorDot ? WORLD_OVERLAY_STYLE.leaderWidth : 1,
    entry.leaderStyle,
  );
  drawAnchorDot(ctx, entry, placement);
  ctx.globalAlpha = alpha * Math.max(0, Math.min(1, Number(contentAlpha) || 0));
  ctx.beginPath();
  roundedRectPath(ctx, x, y, w, h, Number(entry.thumbnailRadius) || 4);
  ctx.fillStyle = entry.thumbnailBackground || WORLD_OVERLAY_STYLE.background;
  ctx.fill();

  const imageX = x + padX;
  const imageY = y + padY;
  if (image && typeof ctx.drawImage === 'function') {
    try {
      ctx.drawImage(image, imageX, imageY, thumbW, thumbH);
    } catch {
      // A source may replace/close a live image slot between frames. Chrome
      // and text remain valid; the next source update supplies the next frame.
    }
  }

  const ruleHeight = Math.max(0, Number(entry.thumbnailRuleHeight) || 0);
  if (ruleHeight > 0) {
    ctx.beginPath();
    roundedRectPath(ctx, x, y, w, ruleHeight, Math.min(1, ruleHeight));
    ctx.fillStyle =
      entry.thumbnailRuleColor || entry.accent || WORLD_OVERLAY_STYLE.accent;
    ctx.fill();
  }

  const titleChars = Math.max(
    0,
    Math.floor(Number(entry.thumbnailTitleChars) || 0),
  );
  const title =
    entry._overlayThumbnailTitle || String(entry.title || '').toUpperCase();
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = entry.thumbnailTitleColor || WORLD_OVERLAY_STYLE.title;
  ctx.font = entry.thumbnailTitleFont || WORLD_OVERLAY_STYLE.fontTitle;
  if (title && titleH > 0) {
    ctx.fillText(
      titleChars > 0 ? title.slice(0, titleChars) : title,
      imageX,
      imageY + thumbH + titleH - 3,
    );
  }
  ctx.restore();
  return placement.rect;
}

/** Paint the protected selected-card treatment. */
function paintSelected(ctx, entry, placement, alpha = 1) {
  ctx.save();
  ctx.globalAlpha = alpha;
  drawCardChrome(ctx, entry, placement, true);
  drawCardText(ctx, entry, placement, true);
  ctx.restore();
  return placement.rect;
}

/** Paint the centered protected tracked-target readout treatment. */
function paintTracked(ctx, entry, placement, alpha = 1) {
  const details = Array.isArray(entry.details) ? entry.details : [];
  const layout = entry._overlayLayout || {};
  const { x, y, w, h } = placement.rect;
  const accent = entry.accent || WORLD_OVERLAY_STYLE.accent;
  ctx.save();
  ctx.globalAlpha = alpha;
  drawLeader(ctx, placement, accent, 1, 1, entry.leaderStyle);
  ctx.beginPath();
  roundedRectPath(ctx, x, y, w, h, 5);
  ctx.fillStyle = WORLD_OVERLAY_STYLE.background;
  ctx.fill();
  ctx.beginPath();
  roundedRectPath(ctx, x, y, w, 2, 1);
  ctx.fillStyle = accent;
  ctx.fill();

  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  const centerX = x + w / 2;
  const titleBaseline = y + layout.padY + layout.titleH - 2;
  ctx.fillStyle = WORLD_OVERLAY_STYLE.title;
  ctx.font = WORLD_OVERLAY_STYLE.fontTrackedTitle;
  const segments = Array.isArray(entry.titleSegments)
    ? entry.titleSegments
    : null;
  if (segments && segments.length) {
    // F4/P2-4: per-token alpha (stale speed dimmed). Total width equals the
    // joined title, so measureOverlayEntry's centering stays exact.
    const total = ctx.measureText(String(entry.title || '')).width;
    let cursor = centerX - total / 2;
    ctx.textAlign = 'left';
    for (const seg of segments) {
      ctx.globalAlpha = alpha * (seg.dim ? 0.45 : 1);
      ctx.fillText(String(seg.text), cursor, titleBaseline);
      cursor += ctx.measureText(String(seg.text)).width;
    }
    ctx.globalAlpha = alpha;
    ctx.textAlign = 'center';
  } else {
    ctx.fillText(String(entry.title || ''), centerX, titleBaseline);
  }
  ctx.fillStyle = WORLD_OVERLAY_STYLE.detail;
  ctx.font = WORLD_OVERLAY_STYLE.fontTrackedDetail;
  for (let i = 0; i < details.length; i++) {
    ctx.fillText(
      String(details[i]),
      centerX,
      titleBaseline + (i + 1) * layout.lineH,
    );
  }
  ctx.restore();
  return placement.rect;
}

/** Dispatch a normalized entry to its pure variant painter. */
export function paintOverlayEntry(
  ctx,
  entry,
  placement,
  alpha = 1,
  leaderProgress = 1,
  contentAlpha = 1,
) {
  if (entry.cardStyle === 'tactical')
    return paintTacticalCard(ctx, entry, placement, alpha);
  if (entry.variant === 'tracked')
    return paintTracked(ctx, entry, placement, alpha);
  if (entry.selected || entry.variant === 'selected')
    return paintSelected(ctx, entry, placement, alpha);
  if (entry.variant === 'thumbnail') {
    return paintThumbnail(
      ctx,
      entry,
      placement,
      alpha,
      leaderProgress,
      contentAlpha,
    );
  }
  if (entry.variant === 'card') {
    return paintCard(
      ctx,
      entry,
      placement,
      alpha,
      leaderProgress,
      contentAlpha,
    );
  }
  if (entry.variant === 'track')
    return paintTrack(ctx, entry, placement, alpha);
  return paintLabel(ctx, entry, placement, alpha);
}
