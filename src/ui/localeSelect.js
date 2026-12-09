/**
 * Language selector adapter.
 *
 * Populates the status panel's #locale-select with every shipped locale and
 * forwards the user's choice to an async `onChange` handler (boot: prepare →
 * set → document language → persist → document translations). DOM-only: the
 * i18n state itself lives in src/i18n, so this adapter stays unit-testable
 * with a fake document, exactly like createStatusBar.
 */
import { getLocale } from '../i18n/index.js';
import { LOCALES, LOCALE_NAMES } from '../i18n/locale.js';

export function createLocaleSelector({
  doc = globalThis.document,
  onChange,
} = {}) {
  const select = doc?.querySelector?.('#locale-select') ?? null;
  if (!select || typeof select.appendChild !== 'function') return null;

  const createElement = (tag) =>
    typeof doc.createElement === 'function'
      ? doc.createElement(tag)
      : { tagName: tag, textContent: '', value: '' };

  for (const code of LOCALES) {
    const option = createElement('option');
    option.value = code;
    option.textContent = LOCALE_NAMES[code] ?? code;
    select.appendChild(option);
  }
  select.value = getLocale();

  let busy = false;
  const listener = () => {
    if (busy || typeof onChange !== 'function') return;
    const requested = select.value;
    busy = true;
    select.disabled = true;
    Promise.resolve()
      .then(() => onChange(requested))
      .catch((error) => {
        console.error('[i18n] locale switch failed', error);
      })
      .finally(() => {
        busy = false;
        select.disabled = false;
        // A failed or rejected switch must not leave the select claiming a
        // locale the page is not actually in.
        select.value = getLocale();
      });
  };
  select.addEventListener('change', listener);

  return {
    select,
    /** Simulate a user choice in tests. */
    choose: (value) => {
      select.value = value;
      listener();
    },
  };
}
