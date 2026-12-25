/**
 * Copy text with a shared, modal-safe fallback.
 *
 * `navigator.clipboard.writeText` is preferred; when it is unavailable or
 * rejects, a readonly 16px textarea is mounted inside the active dialog (if
 * any) so focus traps do not steal focus, selected with an explicit range for
 * iOS Safari, and removed in `finally`. `font-size:16px` also avoids iOS
 * focus-zoom; `readonly` suppresses the virtual keyboard.
 * @param {string} text
 * @param {Document} [doc]
 * @param {{writeText?: (text: string) => Promise<void>}} [clipboard]
 * @returns {Promise<boolean>}
 */
export async function copyText(
  text,
  doc = globalThis.document,
  clipboard = globalThis.navigator?.clipboard,
) {
  const value = String(text ?? '');
  try {
    if (clipboard?.writeText) {
      await clipboard.writeText(value);
      return true;
    }
  } catch {
    /* fall through to execCommand */
  }
  if (!doc?.createElement) return false;
  let area = null;
  try {
    area = doc.createElement('textarea');
    area.value = value;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '0';
    area.style.left = '-9999px';
    area.style.opacity = '0';
    area.style.fontSize = '16px';
    const active = doc.activeElement;
    const host =
      active?.closest?.('[role="dialog"], dialog') ||
      doc.body ||
      doc.documentElement;
    host?.appendChild(area);
    try {
      area.focus({ preventScroll: true });
    } catch {
      area.focus?.();
    }
    area.select();
    area.setSelectionRange?.(0, value.length);
    return Boolean(doc.execCommand?.('copy'));
  } catch {
    return false;
  } finally {
    area?.remove?.();
  }
}
