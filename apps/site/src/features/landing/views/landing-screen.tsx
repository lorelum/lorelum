import { I18nextProvider } from "react-i18next";
import { getLandingI18n } from "../i18n/landing-i18n";
import { LandingNavbar } from "../navigation/landing-navbar";
import { AgentBusSection } from "../sections/agent-bus-section";
import { CinemaStageSection } from "../sections/cinema-stage";
import { FinaleFooterSection } from "../sections/finale-footer-section";
import { HeroSection } from "../sections/hero-section";
import { PackShelfSection } from "../sections/pack-shelf-section";
import { TrustedByStrip } from "../sections/trusted-by-strip";

/**
 * Bilingual Light + Dark redesigned Lorelum landing page backed by `react-i18next`.
 * Uses pure, effortless native scrolling with full-viewport (`100svh`) section rhythm
 * and optically paired Light / Dark Liquid-Glass surfaces synchronized with `html.dark`.
 */
export function LandingScreen({ lang }: { readonly lang: string }) {
  const i18nInstance = getLandingI18n(lang);

  return (
    <I18nextProvider i18n={i18nInstance}>
      <div className="relative min-h-screen w-full overflow-x-clip bg-white text-[#111417] transition-colors duration-200 dark:bg-[#0A0F0D] dark:text-[#F0F5F2]">
        <LandingNavbar lang={lang} appearance="auto" />
        <main className="relative w-full">
          {/* Screen 1 (100svh): Pure Flagship Hero */}
          <HeroSection />

          {/* Screens 2–5 (420vh sticky 100svh Cinema Stage) */}
          <CinemaStageSection />

          {/* Screen 6 (100svh): Optical Agent Constellation Around Lorelum */}
          <AgentBusSection />

          {/* Screen 7 (100svh): Curated Pack Shelf & Open Marketplace */}
          <PackShelfSection />

          {/* Social Proof Infinite Marquee directly above the Closing Finale */}
          <TrustedByStrip />

          {/* Screen 8: Sculptural Closing Optical Stage + Cohesive Architectural Footer */}
          <FinaleFooterSection />
        </main>
      </div>
    </I18nextProvider>
  );
}
