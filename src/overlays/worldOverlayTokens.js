/**
 * @module worldOverlayTokens
 * @description Visual constants shared by the world-overlay host, painters,
 * and source presentation bridges. Keep source selection and data semantics in
 * their owning modules; this file is the single home for cross-source canvas
 * presentation values.
 */

/** Shared visual tokens used by every world-overlay source. */
// Map-card fonts: JetBrains Mono has no Arabic glyphs and the generic
// monospace fallback is a fixed-pitch Arabic face that stretches every word;
// Arabic text falls through to Noto Sans Arabic (loaded with the page fonts).
export const WORLD_OVERLAY_STYLE = Object.freeze({
  background: 'rgba(4, 12, 16, 0.82)',
  selectedBackground: 'rgba(5, 18, 24, 0.94)',
  border: 'rgba(190, 232, 242, 0.18)',
  selectedBorder: 'rgba(107, 232, 255, 0.72)',
  title: 'rgba(232, 240, 244, 0.96)',
  detail: 'rgba(147, 161, 173, 0.92)',
  leader: 'rgba(147, 213, 228, 0.58)',
  accent: '#6be8ff',
  fontLabel: '500 10px "JetBrains Mono", "Noto Sans Arabic", monospace',
  fontTrack: '600 10px "JetBrains Mono", "Noto Sans Arabic", monospace',
  fontTitle: '600 12px "JetBrains Mono", "Noto Sans Arabic", monospace',
  fontDetail: '500 10.5px "JetBrains Mono", "Noto Sans Arabic", monospace',
  fontSelected: '600 13px "JetBrains Mono", "Noto Sans Arabic", monospace',
  fontTrackedTitle: '600 13px "JetBrains Mono", "Noto Sans Arabic", monospace',
  fontTrackedDetail: '500 11px "JetBrains Mono", "Noto Sans Arabic", monospace',
  radius: 4,
  anchorDotRadius: 3.2,
  anchorDotStrokeWidth: 1,
  anchorDotStroke: 'rgba(4, 12, 16, 0.96)',
  leaderWidth: 1.35,
});

/**
 * D-7: single source of truth for card interior metrics shared by the
 * measurement pass (`measureOverlayEntry`) and the painters (`drawCardText`,
 * `paintLabel`, `paintTrack`). Keeping both on one frozen table prevents the
 * measure/draw drift that hardcoded literals in two places invited.
 */
export const WORLD_OVERLAY_CARD_METRICS = Object.freeze({
  trackedPadX: 13,
  selectedPadX: 12,
  labelPadX: 6,
  cardPadX: 9,
  trackedPadY: 9,
  selectedPadY: 8,
  labelPadY: 4,
  cardPadY: 6,
  tacticalSelectedTitleH: 14,
  tacticalTitleH: 12,
  trackedTitleH: 13,
  selectedTitleH: 15,
  labelTitleH: 11,
  cardTitleH: 13,
  trackedLineH: 17,
  selectedLineH: 15,
  cardLineH: 13,
});
