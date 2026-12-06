/**
 * Canonical locale validation delegated to the runtime's ICU implementation.
 * This keeps the authoring contract small while covering the Unicode locale
 * identifiers supported by `Intl` without maintaining locale-data tables.
 */

/** True only when `locale` is valid BCP 47 and already canonically cased. */
export function validateLocalizationLocale(locale: string): boolean {
  if (typeof locale !== "string" || locale.length === 0) return false;
  try {
    return Intl.getCanonicalLocales(locale)[0] === locale;
  } catch {
    return false;
  }
}
