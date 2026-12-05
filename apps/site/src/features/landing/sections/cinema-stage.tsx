import { useCallback, useEffect, useRef, useState } from "react";
import { motion, useMotionValueEvent, useScroll } from "motion/react";
import { useLandingI18n } from "../i18n/landing-i18n";
import type { CinemaChapterId } from "../model/landing-content";
import { ApertureChapter } from "./cinema-aperture";
import { LayeredRepoChapter } from "./cinema-repo";
import { TwinBeamCrChapter } from "./cinema-review";
import { SkillBypassChapter } from "./cinema-skills";
import "../styles/cinema-review-team.css";

// Small hysteresis deadband around chapter boundaries so scrolling near an edge never flickers
const BOUNDARY_DEADBAND = 0.025;

const EDITORIAL_EASE = [0.22, 1, 0.36, 1] as const;

function resolveChapterWithDeadband(
  latest: number,
  currentIndex: number,
  total: number,
): { index: number; localProgress: number } {
  const clamped = Math.max(0, Math.min(0.9999, latest));
  const rawIndex = Math.min(total - 1, Math.floor(clamped * total));
  let nextIndex = currentIndex;

  if (rawIndex > currentIndex) {
    const forwardThreshold = (currentIndex + 1) / total + BOUNDARY_DEADBAND;
    if (clamped >= forwardThreshold || rawIndex > currentIndex + 1) {
      nextIndex = rawIndex;
    }
  } else if (rawIndex < currentIndex) {
    const backwardThreshold = currentIndex / total - BOUNDARY_DEADBAND;
    if (clamped <= backwardThreshold || rawIndex < currentIndex - 1) {
      nextIndex = rawIndex;
    }
  }

  const chapterStart = nextIndex / total;
  const chapterSpan = 1 / total;
  const localProgress = Math.max(0, Math.min(1, (clamped - chapterStart) / chapterSpan));

  return { index: nextIndex, localProgress };
}

function stopIndexFromProgress(localProgress: number): 0 | 1 | 2 {
  return localProgress < 0.34 ? 0 : localProgress < 0.68 ? 1 : 2;
}

function progressFromStopIndex(stopIndex: 0 | 1 | 2): number {
  return stopIndex === 0 ? 0.16 : stopIndex === 1 ? 0.5 : 0.85;
}

function renderChapter(
  id: CinemaChapterId,
  active: boolean,
  ch01Stop: 0 | 1 | 2,
  discreteProgress: number,
) {
  switch (id) {
    case "aperture":
      return (
        <ApertureChapter
          active={active}
          stopIndex={ch01Stop}
          progress={progressFromStopIndex(ch01Stop)}
        />
      );
    case "skills":
      return <SkillBypassChapter active={active} progress={discreteProgress} />;
    case "review":
      return <TwinBeamCrChapter active={active} progress={discreteProgress} />;
    case "team":
      return <LayeredRepoChapter active={active} progress={discreteProgress} />;
  }
}

export function CinemaStageSection() {
  const { content } = useLandingI18n();
  const chapters = content.cinema.chapters;
  const sectionRef = useRef<HTMLElement>(null);

  const [activeIndex, setActiveIndex] = useState(0);
  const [ch01Stop, setCh01Stop] = useState<0 | 1 | 2>(1);

  const activeIndexRef = useRef(0);
  const ch01StopRef = useRef<0 | 1 | 2>(1);
  const progressBarRefs = useRef<Map<number, HTMLSpanElement>>(new Map());
  const scrollLockRef = useRef<{
    targetIdx: number;
    targetY: number;
    timerId: number | null;
  } | null>(null);

  const clearScrollLock = useCallback(() => {
    const current = scrollLockRef.current;
    if (current?.timerId !== null && current?.timerId !== undefined) {
      window.clearTimeout(current.timerId);
    }
    scrollLockRef.current = null;
  }, []);

  const { scrollYProgress } = useScroll({
    target: sectionRef,
    offset: ["start start", "end end"],
  });

  // Pure DOM GPU compositor update for the top progress hairline — ZERO React re-renders!
  const paintProgressBars = useCallback(
    (activeIdx: number, localProgress: number, desktop: boolean) => {
      const clampedScale = desktop ? Math.max(0.1, Math.min(1, localProgress)) : 1;
      for (const [idx, el] of progressBarRefs.current.entries()) {
        el.style.transform = idx === activeIdx ? `scaleX(${clampedScale})` : "scaleX(0)";
      }
    },
    [],
  );

  useEffect(() => {
    const syncViewport = () => {
      const desktop = window.innerWidth >= 1024;
      if (!desktop) {
        if (ch01StopRef.current !== 1) {
          ch01StopRef.current = 1;
          setCh01Stop(1);
        }
        paintProgressBars(activeIndexRef.current, 1, false);
        return;
      }

      const latest = scrollYProgress.get();
      const total = chapters.length;
      const clamped = Math.max(0, Math.min(0.9999, latest));
      const scaled = clamped * total;
      const nextIdx = Math.min(total - 1, Math.floor(scaled));
      const nextLocal = scaled - nextIdx;

      if (nextIdx !== activeIndexRef.current) {
        activeIndexRef.current = nextIdx;
        setActiveIndex(nextIdx);
      }
      if (nextIdx === 0) {
        const nextStop = stopIndexFromProgress(nextLocal);
        if (nextStop !== ch01StopRef.current) {
          ch01StopRef.current = nextStop;
          setCh01Stop(nextStop);
        }
      }
      paintProgressBars(nextIdx, nextLocal, true);
    };

    syncViewport();
    window.addEventListener("resize", syncViewport);
    window.addEventListener("wheel", clearScrollLock, { passive: true });
    window.addEventListener("touchstart", clearScrollLock, { passive: true });
    return () => {
      clearScrollLock();
      window.removeEventListener("resize", syncViewport);
      window.removeEventListener("wheel", clearScrollLock);
      window.removeEventListener("touchstart", clearScrollLock);
    };
  }, [chapters.length, clearScrollLock, paintProgressBars, scrollYProgress]);

  useMotionValueEvent(scrollYProgress, "change", (latest) => {
    if (typeof window === "undefined" || window.innerWidth < 1024) return;

    // Suppress stale or in-flight scroll events while a tab click is syncing window.scrollY
    const lock = scrollLockRef.current;
    if (lock) {
      const rawIdxFromLatest = Math.min(
        chapters.length - 1,
        Math.floor(Math.max(0, Math.min(0.9999, latest)) * chapters.length),
      );
      if (Math.abs(window.scrollY - lock.targetY) <= 8 && rawIdxFromLatest === lock.targetIdx) {
        clearScrollLock();
      } else {
        return;
      }
    }

    const { index, localProgress } = resolveChapterWithDeadband(
      latest,
      activeIndexRef.current,
      chapters.length,
    );

    // 1. Update hairline progress bar purely on the GPU compositor via DOM ref (0 React renders)
    paintProgressBars(index, localProgress, true);

    // 2. Trigger React setState ONLY on discrete chapter milestone or Ch01 stop transitions
    if (index !== activeIndexRef.current) {
      activeIndexRef.current = index;
      setActiveIndex(index);
    }

    if (index === 0) {
      const nextStop = stopIndexFromProgress(localProgress);
      if (nextStop !== ch01StopRef.current) {
        ch01StopRef.current = nextStop;
        setCh01Stop(nextStop);
      }
    }
  });

  const selectChapter = (idx: number) => {
    const safeIdx = Math.max(0, Math.min(chapters.length - 1, idx));
    const targetLocal = 0.36;

    clearScrollLock();
    activeIndexRef.current = safeIdx;
    setActiveIndex(safeIdx);

    if (safeIdx === 0 && ch01StopRef.current !== 1) {
      ch01StopRef.current = 1;
      setCh01Stop(1);
    }

    const desktop = typeof window !== "undefined" && window.innerWidth >= 1024;
    if (!desktop) {
      paintProgressBars(safeIdx, 1, false);
      return;
    }

    paintProgressBars(safeIdx, targetLocal, true);

    const el = sectionRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const scrollable = el.offsetHeight - window.innerHeight;
    if (scrollable <= 40) return;

    const sectionTop = rect.top + window.scrollY;
    const targetProgress = (safeIdx + targetLocal) / chapters.length;
    const targetY = Math.round(sectionTop + targetProgress * scrollable);

    // When the sticky stage is already pinned to the viewport, sync scroll position
    // atomically so the stage plays ONE uninterrupted 120fps transition with zero hitching.
    const isStickyPinned = rect.top <= 4 && rect.bottom >= window.innerHeight - 4;
    const lockDurationMs = isStickyPinned ? 160 : 850;
    const timerId = window.setTimeout(clearScrollLock, lockDurationMs);
    scrollLockRef.current = { targetIdx: safeIdx, targetY, timerId };

    window.scrollTo({
      top: targetY,
      behavior: isStickyPinned ? "instant" : "smooth",
    });
  };

  return (
    <section
      id="why-lorelum"
      ref={sectionRef}
      className="landing-c34 relative w-full border-t border-slate-900/[0.06] bg-white dark:border-white/[0.08] dark:bg-[#080d0b] lg:h-[420vh]"
    >
      <div className="mx-auto flex w-full max-w-[1280px] flex-col px-5 pt-[76px] pb-7 sm:px-8 lg:sticky lg:top-0 lg:flex lg:h-[100svh] lg:flex-col lg:justify-center lg:overflow-hidden lg:pt-[82px] lg:pb-8">
        {/* Calm Flat 4-Chapter Hairline Navigation Rail (Light + Dark) */}
        <div
          role="tablist"
          aria-label="Why Lorelum chapters"
          className="flex shrink-0 flex-wrap items-center gap-x-6 gap-y-2 border-b border-slate-900/[0.08] dark:border-white/[0.08] sm:gap-x-9"
        >
          {chapters.map((chapter, idx) => {
            const isActive = idx === activeIndex;

            return (
              <button
                key={chapter.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => selectChapter(idx)}
                className={`relative inline-flex cursor-pointer items-center gap-2 pb-3 text-[13.5px] font-medium transition-colors duration-200 sm:text-[14px] ${
                  isActive
                    ? "text-[#0f1514] dark:text-[#F2F7F4]"
                    : "text-[#7c8791] hover:text-[#2a343d] dark:text-[#7E9289] dark:hover:text-[#D5E3DC]"
                }`}
              >
                <span
                  className={`font-mono text-[11.5px] transition-colors duration-200 ${
                    isActive
                      ? "text-[#168263] dark:text-[#4CE0B3]"
                      : "text-[#9aa4ad] dark:text-[#5B7067]"
                  }`}
                >
                  {chapter.num}
                </span>
                <span>{chapter.tabLabel}</span>

                <span
                  ref={(node) => {
                    if (node) {
                      progressBarRefs.current.set(idx, node);
                    } else {
                      progressBarRefs.current.delete(idx);
                    }
                  }}
                  aria-hidden="true"
                  className="pointer-events-none absolute right-0 -bottom-px left-0 h-[2px] origin-left bg-gradient-to-r from-[#168263] to-[#35b88f] transition-opacity duration-200 dark:from-[#35b88f] dark:to-[#6ee7b7]"
                  style={{
                    opacity: isActive ? 1 : 0,
                  }}
                />
              </button>
            );
          })}
        </div>

        {/* Zero-Overlap Grid-Stacked Chapter Header Band (Safely Fits 2-Line EN Titles + Subtitles) */}
        <div className="mt-5 mb-5 grid min-h-[118px] w-full shrink-0 grid-cols-1 items-end lg:min-h-[124px]">
          {chapters.map((chapter, idx) => {
            const isActive = idx === activeIndex;
            const glideY = isActive ? 0 : idx < activeIndex ? -16 : 16;
            return (
              <motion.div
                key={chapter.id}
                aria-hidden={!isActive}
                initial={false}
                animate={{ opacity: isActive ? 1 : 0, y: glideY }}
                transition={{ duration: 0.32, ease: EDITORIAL_EASE }}
                className={`col-start-1 row-start-1 max-w-4xl ${
                  isActive ? "pointer-events-auto" : "pointer-events-none"
                }`}
              >
                <h2 className="font-display text-balance text-2xl font-semibold tracking-[-0.03em] text-[#0f1514] dark:text-[#F2F7F4] sm:text-3xl lg:text-[2.4rem] lg:leading-[1.14]">
                  {chapter.title}
                </h2>
                <p className="mt-2 text-[14px] leading-relaxed text-[#556069] dark:text-[#96A8A0] sm:text-[15px]">
                  {chapter.subtitle}
                </p>
              </motion.div>
            );
          })}
        </div>

        {/* ONE Unified Architectural Liquid-Glass Stage Frame Wrapping ALL 4 Chapters Identically */}
        <div className="landing-cinema-unified-stage relative h-[500px] w-full overflow-hidden rounded-[28px] sm:h-[520px] lg:min-h-[470px] lg:max-h-[580px] lg:flex-1">
          {chapters.map((chapter, idx) => {
            const isActive = idx === activeIndex;
            const discreteProgress = isActive ? 0.85 : idx < activeIndex ? 1 : 0;
            const glideY = isActive ? 0 : idx < activeIndex ? -18 : 18;

            return (
              <motion.div
                key={chapter.id}
                aria-hidden={!isActive}
                initial={false}
                animate={{ opacity: isActive ? 1 : 0, y: glideY }}
                transition={{ duration: 0.32, ease: EDITORIAL_EASE }}
                className={`absolute inset-0 ${
                  isActive ? "pointer-events-auto z-10" : "pointer-events-none z-0"
                }`}
              >
                {renderChapter(chapter.id, isActive, ch01Stop, discreteProgress)}
              </motion.div>
            );
          })}
        </div>
      </div>
    </section>
  );
}
