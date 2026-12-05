import { useLandingI18n } from "../i18n/landing-i18n";
import type { TrustedCompanyItem } from "../model/landing-content";
import "../styles/trusted-by-strip.css";

function CompanyLogoItem({ company }: { readonly company: TrustedCompanyItem }) {
  return (
    <li className="flex shrink-0 items-center gap-2.5 px-7 opacity-85 transition-opacity duration-200 hover:opacity-100 dark:opacity-90 dark:hover:opacity-100 sm:px-9">
      <img
        src={company.logoSrc}
        alt={company.textLabel ? "" : company.name}
        aria-hidden={company.textLabel ? true : undefined}
        height={company.opticalHeight}
        loading="lazy"
        decoding="async"
        draggable={false}
        style={{ height: `${company.opticalHeight}px` }}
        className="w-auto max-w-[148px] shrink-0 select-none object-contain"
      />
      {company.textLabel ? (
        <span className="whitespace-nowrap font-sans text-[15.5px] font-semibold tracking-[-0.018em] text-[#1f2933] select-none dark:text-[#ECF3F0] sm:text-[16.5px]">
          {company.textLabel}
        </span>
      ) : null}
    </li>
  );
}

/**
 * Silky GPU-composited infinite horizontal marquee showcasing engineers
 * from leading Chinese & AI technology companies with genuine official colored icons.
 */
export function TrustedByStrip() {
  const { content } = useLandingI18n();
  const { trustedBy } = content;

  return (
    <section
      aria-label={trustedBy.label}
      className="relative w-full overflow-hidden border-y border-slate-900/[0.06] bg-[#FAFBFB] py-9 transition-colors duration-200 dark:border-white/[0.07] dark:bg-[#0D1311] sm:py-11"
    >
      <div className="mx-auto flex w-full max-w-[1280px] flex-col items-center gap-6 px-5 sm:px-8">
        <p className="text-center text-xs font-medium tracking-[0.04em] text-[#6a7480] dark:text-[#8fa098] sm:text-[13px]">
          {trustedBy.label}
        </p>

        <div className="landing-trusted-viewport w-full">
          <div className="landing-trusted-track">
            <ul className="flex shrink-0 items-center">
              {trustedBy.companies.map((company) => (
                <CompanyLogoItem key={`a-${company.id}`} company={company} />
              ))}
            </ul>
            <ul aria-hidden="true" className="flex shrink-0 items-center">
              {trustedBy.companies.map((company) => (
                <CompanyLogoItem key={`b-${company.id}`} company={company} />
              ))}
            </ul>
          </div>
        </div>
      </div>
    </section>
  );
}
