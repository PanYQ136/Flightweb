/**
 * Scanner design inspired by kk376's tactical naval sonar visual style.
 *
 * This is a separate HUD/contact treatment, not a port of that author's shader.
 */
export const CYBER_SONAR_PERIOD_MS = 5_200;
// Parked-scene wake-ups and shared overlays use the fleet cadence. Native
// contacts still compose after layer updates on each actual draw so owner
// color writes cannot flash through during camera/fleet animation.
export const CYBER_SONAR_RENDER_INTERVAL_MS = 80;
export const CYBER_SONAR_FEATHER_DEG = 10;
export const CYBER_SONAR_DEFAULTS = Object.freeze({
  rings: 8,
  range: 100,
  intensity: 70,
  opacity: 84,
  sector: 24,
});

const clamp01 = (value) => Math.min(1, Math.max(0, value));
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const primitiveColors = new WeakMap();

/** Read owner opacity before a hue-only restyle, never our composited opacity.
 * An independently written color still wins, including real freshness changes.
 */
export function cyberSonarBaseAlpha(visual, property = 'color') {
  const current = visual?.[property];
  const state = primitiveColors.get(visual)?.[property];
  const applied = state?.lastAppliedColor;
  return applied &&
    current &&
    current.red === applied.red &&
    current.green === applied.green &&
    current.blue === applied.blue &&
    current.alpha === applied.alpha
    ? state.base.alpha
    : (current?.alpha ?? 1);
}

/** One settings read and one clock/viewport calculation per paint, not contact. */
export function createCyberSonarSampler(
  width,
  height,
  now,
  root = globalThis.document?.documentElement,
) {
  if (now === undefined) now = globalThis.performance?.now?.() ?? 0;
  const settings = readCyberSonarSettings(root);
  const floor = settings.opacity / 100;
  const radius = (Math.min(width * 0.4, height * 0.52) * settings.range) / 100;
  const radiusSquared = radius * radius;
  const angle = cyberSonarAngleDeg(now);
  const feather = Math.min(CYBER_SONAR_FEATHER_DEG, settings.sector * 0.42);
  return {
    floor,
    neutral: floor + (1 - floor) * 0.46,
    at(x, y) {
      if (
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        width <= 0 ||
        height <= 0
      )
        return 1;
      const dx = x - width / 2,
        dy = y - height / 2;
      const distanceSquared = dx * dx + dy * dy;
      if (distanceSquared > radiusSquared) return floor;
      if (distanceSquared < radiusSquared * 0.000625) return 1;
      const delta =
        ((((Math.atan2(dx, -dy) * 180) / Math.PI - angle) % 360) + 360) % 360;
      if (delta > settings.sector) return floor;
      return (
        floor + (1 - floor) * Math.min(1, (settings.sector - delta) / feather)
      );
    },
    label(factor) {
      return (1 + factor) * 0.5;
    },
    tint(base, factor, out) {
      const coverage =
        floor >= 0.9999 ? 1 : clamp01((factor - floor) / (1 - floor));
      out.red = base.red * 0.28 + (0.62 + 0.38 * coverage) * 0.72;
      out.green = base.green * 0.28 + (0.68 + 0.16 * coverage) * 0.72;
      out.blue = base.blue * 0.28 + (0.72 + 0.12 * coverage) * 0.72;
      return out;
    },
  };
}

const datasetNumber = (root, key, fallback) => {
  const value = Number(root?.dataset?.[key]);
  return Number.isFinite(value) ? value : fallback;
};

export function readCyberSonarSettings(
  root = globalThis.document?.documentElement,
) {
  return {
    rings: Math.round(
      clamp(
        datasetNumber(root, 'cyberSonarRings', CYBER_SONAR_DEFAULTS.rings),
        3,
        12,
      ),
    ),
    range: Math.round(
      clamp(
        datasetNumber(root, 'cyberSonarRange', CYBER_SONAR_DEFAULTS.range),
        60,
        120,
      ),
    ),
    intensity: Math.round(
      clamp(
        datasetNumber(
          root,
          'cyberSonarIntensity',
          CYBER_SONAR_DEFAULTS.intensity,
        ),
        0,
        100,
      ),
    ),
    opacity: Math.round(
      clamp(
        datasetNumber(root, 'cyberSonarOpacity', CYBER_SONAR_DEFAULTS.opacity),
        35,
        100,
      ),
    ),
    sector: Math.round(
      clamp(
        datasetNumber(root, 'cyberSonarSector', CYBER_SONAR_DEFAULTS.sector),
        8,
        60,
      ),
    ),
  };
}

const normalizedPhaseMs = (nowMs) => {
  if (!Number.isFinite(nowMs)) return 0;
  return (
    ((nowMs % CYBER_SONAR_PERIOD_MS) + CYBER_SONAR_PERIOD_MS) %
    CYBER_SONAR_PERIOD_MS
  );
};

/** Clockwise sweep heading, where 0 degrees is the top of the keyhole. */
export function cyberSonarAngleDeg(nowMs) {
  return (normalizedPhaseMs(nowMs) / CYBER_SONAR_PERIOD_MS) * 360;
}

export function isCyberSonarEnabled(
  root = globalThis.document?.documentElement,
) {
  return root?.dataset?.cyberSonar !== 'off';
}

/**
 * Whether the map-mode sweep should alter flight presentation. `hudActive`
 * is the HUD's visibility from its owner, which a caller acting on it in the
 * same turn passes; otherwise the rendered `#intel-hud` class answers.
 */
export function isCyberSonarActive({
  root = globalThis.document?.documentElement,
  body = globalThis.document?.body,
  hud,
  hudActive,
  reducedMotion,
} = {}) {
  // Keep optional method calls in the body: production downleveling of nested
  // parameter initializers can otherwise lose the method's receiver binding.
  if (hud === undefined)
    hud = globalThis.document?.getElementById?.('intel-hud');
  if (reducedMotion === undefined)
    reducedMotion =
      globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ??
      false;
  return !!(
    root?.dataset?.uiTheme === 'cyber' &&
    isCyberSonarEnabled(root) &&
    (hudActive ?? hud?.classList?.contains?.('active')) &&
    !body?.classList?.contains?.('cockpit-mode') &&
    !reducedMotion
  );
}

export function isCyberMapThemeActive({
  root = globalThis.document?.documentElement,
  body = globalThis.document?.body,
  hud,
  hudActive,
} = {}) {
  if (hud === undefined)
    hud = globalThis.document?.getElementById?.('intel-hud');
  return !!(
    root?.dataset?.uiTheme === 'cyber' &&
    (hudActive ?? hud?.classList?.contains?.('active')) &&
    !body?.classList?.contains?.('cockpit-mode')
  );
}

// Unsupported engines retain their native contact rendering, without a dimmer
// fallback. Decorative rings remain independent from the contact adapter.
export function isCyberContactThemeActive(options = {}) {
  const root = options.root ?? globalThis.document?.documentElement;
  return (
    isCyberMapThemeActive(options) &&
    root?.dataset?.cyberSonarGpu !== 'unsupported'
  );
}

export function isCyberContactSonarActive(options = {}) {
  return isCyberContactThemeActive(options) && isCyberSonarActive(options);
}
