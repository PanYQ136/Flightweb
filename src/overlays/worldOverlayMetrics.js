/**
 * @module worldOverlayMetrics
 * @description Pure text measurement, distance/altitude curves and placement
 * geometry for the shared world overlay. Painting stays in worldOverlayDraw.js.
 */

import {
  WORLD_OVERLAY_STYLE,
  WORLD_OVERLAY_CARD_METRICS,
} from './worldOverlayTokens.js';

// Two high-cardinality infrastructure sources share this cache; 1024 avoids
// repeated O(n) eviction scans while keeping host-lifetime retention bounded.
const TEXT_MEASURE_CACHE_LIMIT = 1024;
const _textMeasureCache = new Map();
let _textMeasureCacheSize = 0;
// C-14: a single insertion-ordered Map keyed by the cached record itself is
// the LRU index. A hit refreshes recency with delete+set (O(1), no scan), and
// eviction takes the first key instead of walking every font/text bucket.
const _textMeasureLru = new Map();
let _fontInvalidationInstalled = false;
let _fontInvalidationGeneration = 0;
let _observedFontSet = null;

function evictOldestTextMeasureEntry() {
  const oldest = _textMeasureLru.keys().next().value;
  if (!oldest) return;
  const fontCache = _textMeasureCache.get(oldest.font);
  fontCache.delete(oldest.text);
  if (fontCache.size === 0) _textMeasureCache.delete(oldest.font);
  _textMeasureLru.delete(oldest);
  _textMeasureCacheSize--;
}

/** Clear cached text widths after web-font availability changes. */
function clearWorldOverlayTextMeasureCache() {
  _textMeasureCache.clear();
  _textMeasureLru.clear();
  _textMeasureCacheSize = 0;
}

/** Install the font-loading invalidation hooks once, when the API exists. */
function installWorldOverlayFontInvalidation() {
  if (
    _fontInvalidationInstalled ||
    typeof document === 'undefined' ||
    !document.fonts
  )
    return;
  _fontInvalidationInstalled = true;
  _observedFontSet = document.fonts;
  const generation = ++_fontInvalidationGeneration;
  Promise.resolve(document.fonts.ready)
    .then(() => {
      if (generation === _fontInvalidationGeneration)
        clearWorldOverlayTextMeasureCache();
    })
    .catch(() => {});
  _observedFontSet.addEventListener?.(
    'loadingdone',
    clearWorldOverlayTextMeasureCache,
  );
}

/** Remove font hooks and cached measurements when the overlay host is destroyed. */
export function destroyWorldOverlayDraw() {
  _fontInvalidationGeneration++;
  _observedFontSet?.removeEventListener?.(
    'loadingdone',
    clearWorldOverlayTextMeasureCache,
  );
  _observedFontSet = null;
  _fontInvalidationInstalled = false;
  clearWorldOverlayTextMeasureCache();
}

/**
 * Measure text with a font-aware cache.
 * @param {CanvasRenderingContext2D} ctx
 * @param {string} text
 * @param {string} font
 * @returns {number}
 */
function measureWorldOverlayText(ctx, text, font) {
  if (!_fontInvalidationInstalled) installWorldOverlayFontInvalidation();
  const normalizedText = String(text ?? '');
  const normalizedFont = String(font || WORLD_OVERLAY_STYLE.fontLabel);
  let fontCache = _textMeasureCache.get(normalizedFont);
  const cached = fontCache?.get(normalizedText);
  if (cached) {
    _textMeasureLru.delete(cached);
    _textMeasureLru.set(cached, true);
    return cached.width;
  }
  ctx.font = normalizedFont;
  const width = Number(ctx.measureText(normalizedText)?.width) || 0;
  if (!fontCache) {
    fontCache = new Map();
    _textMeasureCache.set(normalizedFont, fontCache);
  }
  const record = { width, font: normalizedFont, text: normalizedText };
  fontCache.set(normalizedText, record);
  _textMeasureLru.set(record, true);
  _textMeasureCacheSize++;
  if (_textMeasureCacheSize > TEXT_MEASURE_CACHE_LIMIT)
    evictOldestTextMeasureEntry();
  return width;
}

/**
 * Append a rounded rectangle to the current Canvas2D path.
 * @param {CanvasRenderingContext2D|Path2D} path
 * @param {number} x
 * @param {number} y
 * @param {number} w
 * @param {number} h
 * @param {number} radius
 */
export function roundedRectPath(
  path,
  x,
  y,
  w,
  h,
  radius = WORLD_OVERLAY_STYLE.radius,
) {
  if (typeof path.roundRect === 'function') {
    path.roundRect(x, y, w, h, radius);
    return;
  }
  const r = Math.max(0, Math.min(Number(radius) || 0, w / 2, h / 2));
  path.moveTo(x + r, y);
  path.arcTo(x + w, y, x + w, y + h, r);
  path.arcTo(x + w, y + h, x, y + h, r);
  path.arcTo(x, y + h, x, y, r);
  path.arcTo(x, y, x + w, y, r);
  path.closePath();
}

/**
 * FIRMS-compatible distance fade: full through 70% of the far range, then a
 * linear ramp to zero. A finite minimum is a hard near-range policy boundary.
 * @param {number} distanceM
 * @param {object} [options]
 * @param {number} [options.minDistance]
 * @param {number} [options.maxDistance]
 * @param {number} [options.fadeStartRatio]
 * @returns {number}
 */
export function distanceFade(
  distanceM,
  {
    minDistance = 0,
    maxDistance = Number.POSITIVE_INFINITY,
    fadeStartRatio = 0.7,
  } = {},
) {
  if (!Number.isFinite(distanceM)) return 0;
  const min = Number.isFinite(minDistance) ? Math.max(0, minDistance) : 0;
  if (distanceM < min) return 0;
  if (!Number.isFinite(maxDistance)) return 1;
  const max = Math.max(min, maxDistance);
  if (distanceM >= max) return 0;
  const ratio = Math.max(0, Math.min(1, Number(fadeStartRatio) || 0));
  const fadeStart = min + (max - min) * ratio;
  if (distanceM <= fadeStart || fadeStart >= max) return 1;
  return 1 - (distanceM - fadeStart) / (max - fadeStart);
}

/**
 * Cesium NearFarScalar-compatible distance scale for a complete overlay card.
 * Values clamp outside the curve and interpolate linearly between its stops.
 * @param {number} distanceM
 * @param {object|null} [curve]
 * @param {number} [curve.near]
 * @param {number} [curve.nearValue]
 * @param {number} [curve.far]
 * @param {number} [curve.farValue]
 * @returns {number}
 */
export function distanceScale(distanceM, curve = null) {
  if (!curve || !Number.isFinite(distanceM)) return 1;
  const near = Math.max(0, Number(curve.near) || 0);
  const far = Math.max(near, Number(curve.far) || near);
  const nearValue = Math.max(0, Number(curve.nearValue) || 0);
  const farValue = Math.max(0, Number(curve.farValue) || 0);
  if (distanceM <= near || far === near) return nearValue;
  if (distanceM >= far) return farValue;
  const progress = (distanceM - near) / (far - near);
  return nearValue + (farValue - nearValue) * progress;
}

/**
 * Source-configurable camera-altitude scale for a complete overlay card.
 * The first leg may use smoothstep to preserve CCTV's shipped street-to-city
 * transition; the second leg is linear and clamps at the source's minimum.
 * @param {number} altitudeM
 * @param {object|null} [curve]
 * @returns {number}
 */
export function altitudeScale(altitudeM, curve = null) {
  if (!curve || !Number.isFinite(altitudeM)) return 1;
  const fullEnd = Number(curve.fullEnd);
  const midEnd = Number(curve.midEnd);
  const end = Number(curve.end);
  const midValue = Number(curve.midValue);
  const endValue = Number(curve.endValue);
  if (
    !Number.isFinite(fullEnd) ||
    !Number.isFinite(midEnd) ||
    !Number.isFinite(end) ||
    !Number.isFinite(midValue) ||
    !Number.isFinite(endValue)
  )
    return 1;
  if (altitudeM <= fullEnd) return 1;
  if (altitudeM <= midEnd) {
    const span = Math.max(1, midEnd - fullEnd);
    let progress = Math.max(0, Math.min(1, (altitudeM - fullEnd) / span));
    if (curve.smoothToMid === true)
      progress = progress * progress * (3 - 2 * progress);
    return 1 + (midValue - 1) * progress;
  }
  if (altitudeM >= end) return endValue;
  const progress = Math.max(
    0,
    Math.min(1, (altitudeM - midEnd) / Math.max(1, end - midEnd)),
  );
  return midValue + (endValue - midValue) * progress;
}

/**
 * Linear camera-altitude fade. Sources opt in with finite fade boundaries.
 * @param {number} altitudeM
 * @param {object} [options]
 * @param {number} [options.minAltitude]
 * @param {number} [options.fadeStart]
 * @param {number} [options.fadeEnd]
 * @returns {number}
 */
export function altitudeFade(
  altitudeM,
  {
    minAltitude = Number.NEGATIVE_INFINITY,
    fadeStart = Number.POSITIVE_INFINITY,
    fadeEnd = Number.POSITIVE_INFINITY,
  } = {},
) {
  if (!Number.isFinite(altitudeM)) return 1;
  if (Number.isFinite(minAltitude) && altitudeM < minAltitude) return 0;
  if (!Number.isFinite(fadeEnd)) return 1;
  const end = fadeEnd;
  const start = Number.isFinite(fadeStart) ? Math.min(fadeStart, end) : end;
  if (altitudeM <= start) return 1;
  if (altitudeM >= end || start === end) return 0;
  return 1 - (altitudeM - start) / (end - start);
}

export function trackDisplayText(entry) {
  const title = entry?.title || '';
  const detail = Array.isArray(entry?.details) ? entry.details[0] || '' : '';
  if (
    entry._overlayTrackDisplayTitle !== title ||
    entry._overlayTrackDisplayDetail !== detail
  ) {
    entry._overlayTrackDisplayTitle = title;
    entry._overlayTrackDisplayDetail = detail;
    entry._overlayTrackDisplayText =
      title && detail ? `${title} · ${detail}` : title || detail;
  }
  return entry._overlayTrackDisplayText || '';
}

/**
 * Measure the selected entry variant into a caller-owned layout object.
 * @param {CanvasRenderingContext2D} ctx
 * @param {object} entry
 * @param {object} [out]
 * @returns {{w:number,h:number,padX:number,padY:number,titleH:number,lineH:number,thumbW:number,thumbH:number}}
 */
export function measureOverlayEntry(ctx, entry, out = {}) {
  const variant = entry?.selected
    ? 'selected'
    : String(entry?.variant || 'label');
  const details = Array.isArray(entry?.details) ? entry.details : [];
  const selected = variant === 'selected';
  const tracked = variant === 'tracked';
  const tactical = entry?.cardStyle === 'tactical';
  const titleFont = tracked
    ? WORLD_OVERLAY_STYLE.fontTrackedTitle
    : selected
      ? WORLD_OVERLAY_STYLE.fontSelected
      : WORLD_OVERLAY_STYLE.fontTitle;
  let titleWidth = measureWorldOverlayText(
    ctx,
    entry?.title || '',
    variant === 'label' ? WORLD_OVERLAY_STYLE.fontLabel : titleFont,
  );
  if (variant === 'track' && details[0]) {
    titleWidth = measureWorldOverlayText(
      ctx,
      trackDisplayText(entry),
      WORLD_OVERLAY_STYLE.fontTrack,
    );
  }
  let detailWidth = 0;
  for (let i = 0; i < details.length; i++) {
    detailWidth = Math.max(
      detailWidth,
      measureWorldOverlayText(
        ctx,
        details[i],
        tracked
          ? WORLD_OVERLAY_STYLE.fontTrackedDetail
          : WORLD_OVERLAY_STYLE.fontDetail,
      ),
    );
  }

  out.padX = tracked
    ? WORLD_OVERLAY_CARD_METRICS.trackedPadX
    : selected
      ? WORLD_OVERLAY_CARD_METRICS.selectedPadX
      : variant === 'label' || variant === 'track'
        ? WORLD_OVERLAY_CARD_METRICS.labelPadX
        : WORLD_OVERLAY_CARD_METRICS.cardPadX;
  out.padY = tracked
    ? WORLD_OVERLAY_CARD_METRICS.trackedPadY
    : selected
      ? WORLD_OVERLAY_CARD_METRICS.selectedPadY
      : variant === 'label' || variant === 'track'
        ? WORLD_OVERLAY_CARD_METRICS.labelPadY
        : WORLD_OVERLAY_CARD_METRICS.cardPadY;
  out.titleH = tactical
    ? selected
      ? WORLD_OVERLAY_CARD_METRICS.tacticalSelectedTitleH
      : WORLD_OVERLAY_CARD_METRICS.tacticalTitleH
    : tracked
      ? WORLD_OVERLAY_CARD_METRICS.trackedTitleH
      : selected
        ? WORLD_OVERLAY_CARD_METRICS.selectedTitleH
        : variant === 'label' || variant === 'track'
          ? WORLD_OVERLAY_CARD_METRICS.labelTitleH
          : WORLD_OVERLAY_CARD_METRICS.cardTitleH;
  out.lineH = tracked
    ? WORLD_OVERLAY_CARD_METRICS.trackedLineH
    : selected
      ? WORLD_OVERLAY_CARD_METRICS.selectedLineH
      : WORLD_OVERLAY_CARD_METRICS.cardLineH;
  out.thumbW = 0;
  out.thumbH = 0;

  if (variant === 'thumbnail') {
    out.padX = Math.max(0, Number(entry?.thumbnailPadX) || 0);
    out.padY = Math.max(0, Number(entry?.thumbnailPadTop) || 0);
    out.padBottom = Math.max(0, Number(entry?.thumbnailPadBottom) || 0);
    out.titleGap = Math.max(0, Number(entry?.thumbnailTitleGap) || 0);
    const thumbnailTitleHeight = Number(entry?.thumbnailTitleHeight);
    out.titleH = Number.isFinite(thumbnailTitleHeight)
      ? Math.max(0, thumbnailTitleHeight)
      : out.titleH;
    out.thumbW = Math.max(1, Number(entry?.thumbnailWidth) || 96);
    out.thumbH = Math.max(1, Number(entry?.thumbnailHeight) || 54);
    out.w = out.thumbW + out.padX * 2;
    out.h = out.padY + out.thumbH + out.titleGap + out.titleH + out.padBottom;
  } else {
    out.w = Math.ceil(Math.max(titleWidth, detailWidth)) + out.padX * 2;
    out.h = out.padY * 2 + out.titleH + details.length * out.lineH;
  }
  out.w = Math.max(8, out.w);
  out.h = Math.max(8, out.h);
  return out;
}

function writePlacement(
  out,
  corner,
  x,
  y,
  w,
  h,
  anchorX,
  anchorY,
  signedLeaderOffset = 0,
) {
  const placement = out || {};
  placement.corner = corner;
  placement.rect ||= {};
  placement.rect.x = Math.round(x);
  placement.rect.y = Math.round(y);
  placement.rect.w = w;
  placement.rect.h = h;
  placement.centerX = placement.rect.x + w / 2;
  placement.centerY = placement.rect.y + h / 2;
  placement.anchorX = anchorX;
  placement.anchorY = anchorY;
  // This value is computed once per entry below and copied into every pooled
  // placement. Keeping the signed pixel offset a Smi avoids boxing a fresh
  // `anchor +/- offset` double on every placement write.
  placement.leaderOffset = signedLeaderOffset;
  if (corner === 'above' || corner === 'below') {
    placement.leadFromX = anchorX;
    placement.leadFromY = anchorY;
    // Strictly vertical, always — the shipped leader ran from the anchor's sx to
    // the card edge at the same sx with no clamp. Clamping the endpoint into the
    // card rect made the stub visibly diagonal whenever a viewport-edge clamp had
    // pushed the card sideways off its anchor, which reads as "the card isn't
    // attached to that camera".
    placement.leadToX = anchorX;
    placement.leadToY =
      corner === 'above' ? placement.rect.y + h : placement.rect.y;
  } else {
    placement.leadFromX = anchorX;
    placement.leadFromY = anchorY;
    placement.leadToX =
      corner === 'left' ? placement.rect.x + w : placement.rect.x;
    placement.leadToY = Math.max(
      placement.rect.y,
      Math.min(anchorY, placement.rect.y + h),
    );
  }
  return placement;
}

const PLACEMENT_ORDERS = Object.freeze({
  above: Object.freeze(['above', 'below', 'right', 'left']),
  below: Object.freeze(['below', 'above', 'right', 'left']),
  right: Object.freeze(['right', 'above', 'below', 'left']),
  left: Object.freeze(['left', 'above', 'below', 'right']),
});

const VERTICAL_PLACEMENT_ORDERS = Object.freeze({
  above: Object.freeze(['above', 'below']),
  below: Object.freeze(['below', 'above']),
});

function clampPlacementCoordinate(value, size, viewportSize, margin = 4) {
  return Math.max(
    margin,
    Math.min(value, Math.max(margin, viewportSize - size - margin)),
  );
}

/**
 * Build deterministic above/below/right/left placements, clamped to the live
 * viewport. The caller may reuse `out` and its placement objects every frame.
 * @param {object} input
 * @param {number} input.anchorX
 * @param {number} input.anchorY
 * @param {number} input.width
 * @param {number} input.height
 * @param {number} input.viewportWidth
 * @param {number} input.viewportHeight
 * @param {number} [input.gap]
 * @param {string} [input.preferred]
 * @param {number} [input.leaderOffset]
 * @param {boolean} [input.verticalOnly]
 * @param {number} [input.viewportMargin]
 * @param {Array<object>} [out]
 * @returns {Array<object>}
 */
export function placementVariants(
  {
    anchorX,
    anchorY,
    width,
    height,
    viewportWidth,
    viewportHeight,
    gap = 12,
    preferred = 'auto',
    leaderOffset = 0,
    verticalOnly = false,
    viewportMargin = 4,
  },
  out = [],
) {
  const automatic = anchorY - gap - height >= 4 ? 'above' : 'below';
  const orders = verticalOnly ? VERTICAL_PLACEMENT_ORDERS : PLACEMENT_ORDERS;
  const order = orders[preferred] || orders[automatic];
  let positiveLeaderOffset = leaderOffset;
  let negativeLeaderOffset = leaderOffset;
  if (leaderOffset !== 0) {
    positiveLeaderOffset = Math.round(leaderOffset);
    negativeLeaderOffset = -positiveLeaderOffset;
  }
  for (let i = 0; i < order.length; i++) {
    const corner = order[i];
    let x = anchorX - width / 2;
    let y = anchorY - gap - height;
    if (corner === 'below') y = anchorY + gap;
    else if (corner === 'right') {
      x = anchorX + gap;
      y = anchorY - height / 2;
    } else if (corner === 'left') {
      x = anchorX - gap - width;
      y = anchorY - height / 2;
    }
    out[i] = writePlacement(
      out[i],
      corner,
      clampPlacementCoordinate(x, width, viewportWidth, viewportMargin),
      clampPlacementCoordinate(y, height, viewportHeight, viewportMargin),
      width,
      height,
      anchorX,
      anchorY,
      corner === 'above' || corner === 'left'
        ? negativeLeaderOffset
        : positiveLeaderOffset,
    );
  }
  out.length = order.length;
  return out;
}
