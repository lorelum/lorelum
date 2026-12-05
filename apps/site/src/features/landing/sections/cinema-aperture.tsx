import { useEffect, useState } from "react";
import { Check } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useLandingI18n } from "../i18n/landing-i18n";
import "../styles/cinema-recall-skills.css";

// 3 calm, magnetic scroll stops across the chapter:
// 0 -> React Derived (1), 1 -> Message Ack (3), 2 -> Auth Boundary (4)
const MILESTONE_CARD_INDICES = [1, 3, 4] as const;

/**
 * Pure-flat 2D fanned horizontal arc layout inspired by v2-02.
 * Flanking +-1 cards sit at +-352px (inner edge +-270px) cleanly outside the
 * centered 512px (+-256px) focal Liquid-Glass card — zero peeking text behind glass.
 */
function getFlatFanGeometry(offset: number) {
  const abs = Math.abs(offset);
  const sign = offset < 0 ? -1 : 1;

  if (abs === 0) {
    return { x: 0, y: 0, rotate: 0, scale: 0.96, opacity: 0, zIndex: 4 };
  }
  if (abs === 1) {
    return { x: sign * 352, y: 6, rotate: sign * 2.4, scale: 0.96, opacity: 0.95, zIndex: 16 };
  }
  if (abs === 2) {
    return { x: sign * 520, y: 20, rotate: sign * 5, scale: 0.9, opacity: 0.74, zIndex: 12 };
  }
  if (abs === 3) {
    return { x: sign * 674, y: 38, rotate: sign * 7.5, scale: 0.84, opacity: 0.34, zIndex: 8 };
  }
  return {
    x: sign * (674 + (abs - 3) * 124),
    y: 56,
    rotate: sign * 9.5,
    scale: 0.78,
    opacity: 0.08,
    zIndex: 4,
  };
}

export function ApertureChapter({
  active = true,
  stopIndex,
  progress = 0.5,
}: {
  readonly active?: boolean;
  readonly stopIndex?: number;
  readonly progress?: number;
}) {
  const { content } = useLandingI18n();
  const { aperture } = content.cinema;
  const cards = aperture.cards;

  const clampedProgress = Math.max(0, Math.min(1, progress));
  const milestoneIdx =
    typeof stopIndex === "number"
      ? Math.max(0, Math.min(2, Math.round(stopIndex)))
      : clampedProgress < 0.34
        ? 0
        : clampedProgress < 0.68
          ? 1
          : 2;

  const targetCardIdx = MILESTONE_CARD_INDICES[milestoneIdx] ?? 3;
  const focusIdx = Math.min(cards.length - 1, targetCardIdx);
  const activeCard = cards[focusIdx] ?? cards[0]!;

  const [transitionMeta, setTransitionMeta] = useState({
    lastIdx: focusIdx,
    direction: 1,
    pulse: 0,
  });

  useEffect(() => {
    setTransitionMeta((prev) =>
      prev.lastIdx === focusIdx
        ? prev
        : {
            lastIdx: focusIdx,
            direction: focusIdx > prev.lastIdx ? 1 : -1,
            pulse: prev.pulse + 1,
          },
    );
  }, [focusIdx]);

  const orbShiftX = (milestoneIdx - 1) * 38;

  return (
    <div
      data-active={active ? "true" : "false"}
      aria-label={aperture.libraryLabel}
      className="landing-c12 landing-c12-aperture-stage relative flex h-full min-h-0 w-full flex-col justify-between overflow-hidden bg-transparent px-6 py-6 sm:px-10 sm:py-8"
    >
      {/* 3 Lush Drifting Luminous Mint-Emerald Caustic Bokeh Orbs (Pure GPU, ZERO RAF/blur) */}
      <div
        aria-hidden="true"
        style={{ transform: `translate3d(${orbShiftX}px, 0, 0)` }}
        className="pointer-events-none absolute inset-0 z-0 transition-transform duration-700 ease-out"
      >
        <div className="landing-c12-bokeh-orb-1 absolute left-1/2 top-[46%] h-[580px] w-[580px] -translate-x-1/2 -translate-y-1/2 rounded-full" />
        <div className="landing-c12-bokeh-orb-2 absolute left-[59%] top-[56%] h-[380px] w-[380px] -translate-x-1/2 -translate-y-1/2 rounded-full" />
        <div className="landing-c12-bokeh-orb-3 absolute left-[38%] top-[36%] h-[320px] w-[320px] -translate-x-1/2 -translate-y-1/2 rounded-full" />
      </div>

      {/* TOP QUIET HEADER */}
      <div className="relative z-20 flex items-center justify-between gap-2">
        <div className="inline-flex items-center gap-2 text-[13px] font-medium text-[#4a5965] dark:text-[#96A9A0]">
          <span className="size-2 rounded-full bg-[#35b88f]" />
          <span>{aperture.libraryLabel}</span>
        </div>

        <span className="font-mono text-xs tabular-nums text-[#7a8793] dark:text-[#96A9A0]">
          0{milestoneIdx + 1} / 03
        </span>
      </div>

      {/* CENTER STAGE: PURE-FLAT 2D FANNED GALLERY + LUSH LIQUID-GLASS FOCAL CARD */}
      <div className="relative z-10 my-2 flex min-h-0 flex-1 items-center justify-center">
        {/* Soft Radiant Emerald Aura Directly Behind Centered Focal Glass Card */}
        <div
          aria-hidden="true"
          className="landing-c12-focal-aura pointer-events-none absolute z-20 h-[270px] w-[420px] rounded-full sm:w-[590px]"
        />

        {/* Passive Flat Fanned Rule Cards with Seamless Light/Dark Alpha Edge Mask */}
        <div className="landing-c12-fan-mask relative flex h-[250px] w-full items-center justify-center">
          {cards.map((card, idx) => {
            const offset = idx - focusIdx;
            const geom = getFlatFanGeometry(offset);

            return (
              <motion.div
                key={card.id}
                initial={false}
                animate={{
                  x: geom.x,
                  y: geom.y,
                  rotate: geom.rotate,
                  scale: geom.scale,
                  opacity: geom.opacity,
                }}
                transition={{
                  type: "spring",
                  stiffness: 240,
                  damping: 30,
                  mass: 0.92,
                }}
                style={{ zIndex: geom.zIndex }}
                className="landing-c12-fan-card pointer-events-none absolute flex h-[196px] w-[164px] flex-col justify-between rounded-[22px] p-4 text-left select-none"
              >
                <div>
                  <div className="truncate text-[14px] font-semibold leading-snug tracking-[-0.015em] text-[#263038] dark:text-[#E2ECE7]">
                    {card.shortLabel}
                  </div>
                  <p className="mt-2 line-clamp-3 text-[12px] leading-[1.48] text-[#788490] dark:text-[#8A9D94]">
                    {card.title}
                  </p>
                </div>

                <div className="truncate font-mono text-[10.5px] text-[#94a0ab] dark:text-[#667970]">
                  {card.pack}
                </div>
              </motion.div>
            );
          })}
        </div>

        {/* CENTERPIECE LOCKED-DIMENSION APPLE LIQUID-GLASS FOCAL CARD */}
        <div className="landing-c12-focal-glass pointer-events-none absolute z-30 h-[210px] w-[356px] overflow-hidden rounded-[26px] px-6 py-5 sm:w-[512px] sm:px-7 sm:py-6">
          {/* Crisp Diagonal Specular Light Sheen Sweep on Milestone Switch */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 overflow-hidden rounded-[26px]"
          >
            <div
              key={`sheen-${transitionMeta.pulse}`}
              className="landing-c12-sheen-bar absolute inset-y-0 left-0"
            />
          </div>

          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              key={activeCard.id}
              initial={{ opacity: 0, x: transitionMeta.direction * 14 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: transitionMeta.direction * -12 }}
              transition={{ duration: 0.22, ease: [0.22, 0.61, 0.36, 1] }}
              className="relative z-10 flex h-full flex-col justify-between"
            >
              <div className="flex items-start gap-4">
                {/* Iconic v2-02 Luminous Mint Check Anchor */}
                <span className="mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-full bg-emerald-500/[0.13] text-[#168263] ring-1 ring-emerald-500/20 sm:size-11 dark:bg-emerald-400/[0.15] dark:text-[#6EE7B7] dark:ring-emerald-400/25">
                  <Check className="size-5" strokeWidth={2.4} />
                </span>

                <div className="min-w-0 flex-1">
                  <h3 className="line-clamp-2 h-[58px] text-[19px] font-semibold leading-[1.32] tracking-[-0.024em] text-[#0f6b53] sm:text-[22px] dark:text-[#76E5BE]">
                    {activeCard.title}
                  </h3>
                  <p className="mt-1.5 line-clamp-2 h-[44px] text-[13.5px] leading-[1.56] text-[#4a5763] sm:text-[14px] dark:text-[#C0D0C8]">
                    {activeCard.summary}
                  </p>
                </div>
              </div>

              {/* Fixed-Height Metadata Footer — Generous Width so Full practiceId Never Clips */}
              <div className="flex h-[28px] items-center gap-2 border-t border-emerald-950/[0.06] pt-2 font-mono text-[11px] text-[#6d7a86] dark:border-emerald-300/[0.12] dark:text-[#9AB0A6]">
                <span className="shrink-0 font-medium text-[#168263] dark:text-[#4CE0B3]">
                  {activeCard.pack}
                </span>
                <span className="shrink-0 text-slate-300 dark:text-white/20">·</span>
                <span className="min-w-0 flex-1 truncate text-[#596773] dark:text-[#9AB0A6]">
                  {activeCard.practiceId}
                </span>
                <span className="w-[46px] shrink-0 rounded-full bg-emerald-500/[0.1] py-0.5 text-center text-[10.5px] font-semibold tabular-nums text-[#137c65] dark:bg-emerald-400/15 dark:text-[#6EE7B7]">
                  {activeCard.score}
                </span>
              </div>
            </motion.div>
          </AnimatePresence>
        </div>
      </div>

      {/* BOTTOM LOCKED-DIMENSION BAR: FLOATING QUERY PILL + PASSIVE PROGRESS */}
      <div className="relative z-20 flex flex-col items-center gap-3.5">
        {/* Airy Light / Smoked Dark Query Capsule (Locked Width & Height) */}
        <div className="landing-c12-query-pill flex h-[54px] w-full max-w-[740px] items-center justify-between gap-3 rounded-full pl-5 pr-2 sm:pl-6">
          <div className="flex min-w-0 flex-1 items-center gap-2 font-mono text-[12.5px] sm:text-[13px]">
            <span className="shrink-0 font-semibold text-[#168263] dark:text-[#4CE0B3]">
              $ lore query
            </span>
            <AnimatePresence mode="wait" initial={false}>
              <motion.span
                key={activeCard.id}
                initial={{ opacity: 0, y: 3 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -3 }}
                transition={{ duration: 0.16 }}
                className="min-w-0 flex-1 truncate text-[#1c252c] dark:text-[#EEF5F1]"
              >
                &quot;{activeCard.query}&quot;
              </motion.span>
            </AnimatePresence>
          </div>

          {/* Accurate On-Demand Recall Emerald Pill (Fixed Width) */}
          <span className="hidden h-9 min-w-[210px] shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-full bg-[#168263] px-4 text-[12px] font-medium text-white shadow-[0_6px_18px_-6px_rgba(22,130,99,0.58)] sm:inline-flex dark:bg-[#19916e] dark:text-[#f2fff9]">
            <span className="landing-c12-pulse-dot size-1.5 shrink-0 rounded-full bg-[#8ef5c8]" />
            <span>{aperture.contextRatioSuffix}</span>
          </span>
        </div>

        {/* Quiet Comparison Notes + Passive 3-Milestone Indicator */}
        <div className="flex w-full flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center justify-center gap-2 sm:justify-start">
            <span className="landing-c12-soft-pill rounded-full px-3.5 py-1.5 text-[11.5px] text-[#586572] dark:text-[#90A39A]">
              {aperture.compareStatic}
            </span>
            <span className="landing-c12-soft-pill rounded-full px-3.5 py-1.5 text-[11.5px] text-[#586572] dark:text-[#90A39A]">
              {aperture.compareSkill}
            </span>
          </div>

          {/* Passive Minimal 3-Stop Indicator (GPU-Only Transitions) */}
          <div aria-hidden="true" className="mx-auto flex items-center gap-2 sm:mx-0">
            {MILESTONE_CARD_INDICES.map((cardIdx, idx) => (
              <span
                key={cardIdx}
                className={`h-1.5 rounded-full transition-[width,background-color] duration-300 ${
                  idx === milestoneIdx
                    ? "w-6 bg-[#168263] dark:bg-[#4CE0B3]"
                    : "w-1.5 bg-slate-900/[0.15] dark:bg-white/[0.18]"
                }`}
              />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
