import i18next, { type i18n as I18nInstance, type Resource } from "i18next";
import { initReactI18next } from "react-i18next";
import { i18n as siteLocaleConfig } from "./config";

export type SupportedLocale = "en" | "zh";

export function normalizeLocale(lang: string): SupportedLocale {
  return lang === "zh" ? "zh" : (siteLocaleConfig.defaultLanguage as SupportedLocale);
}

/**
 * Create a synchronous, per-locale isolated `i18next` instance.
 *
 * Isolating one instance per locale avoids cross-request language mutations
 * during concurrent SSR / Cloudflare Workers rendering while keeping
 * standard `react-i18next` hooks (`useTranslation`) ergonomic across components.
 */
export function createScopedI18n(
  locale: SupportedLocale,
  defaultNS: string,
  resources: Resource,
): I18nInstance {
  const instance = i18next.createInstance();
  instance.use(initReactI18next);
  // Synchronous init because resources are bundled in-memory (no async backend).
  void instance.init({
    lng: locale,
    fallbackLng: siteLocaleConfig.defaultLanguage,
    supportedLngs: [...siteLocaleConfig.languages],
    defaultNS,
    ns: [defaultNS],
    resources,
    interpolation: {
      escapeValue: false,
    },
    initAsync: false,
    react: {
      useSuspense: false,
    },
  });
  return instance;
}
