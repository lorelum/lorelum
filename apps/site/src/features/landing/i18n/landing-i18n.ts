import type { i18n as I18nInstance } from "i18next";
import { useTranslation } from "react-i18next";
import { createScopedI18n, normalizeLocale, type SupportedLocale } from "@/shared/i18n/i18next";
import {
  getLandingContent,
  landingI18nResources,
  type LandingContent,
} from "../model/landing-content";

const LANDING_NS = "landing";

const cachedInstances = new Map<SupportedLocale, I18nInstance>();

/** Return a cached, SSR-safe `i18next` instance for the requested landing locale. */
export function getLandingI18n(lang: string): I18nInstance {
  const locale = normalizeLocale(lang);
  const existing = cachedInstances.get(locale);
  if (existing) return existing;
  const created = createScopedI18n(locale, LANDING_NS, landingI18nResources);
  cachedInstances.set(locale, created);
  return created;
}

/**
 * Typed `react-i18next` hook for landing sections.
 *
 * Exposes standard `t` from `useTranslation("landing")` alongside typed object
 * lookup via `i18next` (`returnObjects: true`) so both string keys and rich
 * structured datasets flow through `react-i18next`.
 */
export function useLandingI18n() {
  const { t, i18n } = useTranslation(LANDING_NS);
  const locale = normalizeLocale(i18n.resolvedLanguage ?? i18n.language);
  const bundle =
    (i18n.getResourceBundle(locale, LANDING_NS) as LandingContent | undefined) ??
    getLandingContent(locale);
  return { t, i18n, locale, content: bundle };
}
