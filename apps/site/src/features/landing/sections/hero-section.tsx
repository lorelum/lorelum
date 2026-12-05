import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type PointerEvent,
} from "react";
import { Link } from "@tanstack/react-router";
import {
  AlertTriangle,
  ArrowRight,
  BookMarked,
  Check,
  CheckCircle2,
  Copy,
  Database,
  FileText,
  GitCompare,
  GitPullRequest,
  Layers,
  ShieldCheck,
  Workflow,
  Zap,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { AgentIcon, LorelumMark } from "../components/agent-icons";
import { useLandingI18n } from "../i18n/landing-i18n";
import type { AgentHostId, DiffLine } from "../model/landing-content";
import { HeroCanvas, type HeroCanvasPoints } from "./hero-canvas";
import "../styles/hero.css";

interface ChipStyleMeta {
  readonly icon: ComponentType<{ className?: string }>;
  readonly tilt: number;
}

const CHIP_META: Readonly<Record<string, ChipStyleMeta>> = {
  agentsmd: { icon: FileText, tilt: -2.2 },
  "react-state": { icon: Layers, tilt: 2.1 },
  "react-perf": { icon: Zap, tilt: -1.5 },
  "payment-arch": { icon: Workflow, tilt: 1.8 },
  "sql-tx": { icon: Database, tilt: -2.4 },
  "auth-sec": { icon: ShieldCheck, tilt: -1.4 },
  "cr-list": { icon: GitCompare, tilt: 2.0 },
  postmortem: { icon: AlertTriangle, tilt: 2.3 },
  "pr-guide": { icon: GitPullRequest, tilt: -1.8 },
  "team-pack": { icon: BookMarked, tilt: 1.6 },
};

const AUTO_CYCLE_MS = 4200;
const ROTATOR_CYCLE_MS = 2600;

interface HeroRotatorItem {
  readonly key: string;
  readonly labelZh: string;
  readonly labelEn: string;
  readonly hostId: AgentHostId | null;
  readonly textClass: string;
  readonly slotClass: string;
}

const HERO_ROTATOR_ITEMS: readonly HeroRotatorItem[] = [
  {
    key: "all",
    labelZh: "每个 Agent",
    labelEn: "Every Agent",
    hostId: null,
    textClass: "lh-rotator-lorelum",
    slotClass: "lh-rotator-slot--lorelum",
  },
  {
    key: "codex",
    labelZh: "Codex",
    labelEn: "Codex",
    hostId: "codex",
    textClass: "lh-rotator-codex",
    slotClass: "lh-rotator-slot--codex",
  },
  {
    key: "omp",
    labelZh: "Oh-My-Pi",
    labelEn: "Oh-My-Pi",
    hostId: "omp",
    textClass: "lh-rotator-omp",
    slotClass: "lh-rotator-slot--omp",
  },
  {
    key: "agy",
    labelZh: "Antigravity",
    labelEn: "Antigravity",
    hostId: "agy",
    textClass: "lh-rotator-agy",
    slotClass: "lh-rotator-slot--agy",
  },
  {
    key: "claude",
    labelZh: "Claude Code",
    labelEn: "Claude Code",
    hostId: "claude",
    textClass: "lh-rotator-claude",
    slotClass: "lh-rotator-slot--claude",
  },
  {
    key: "cursor",
    labelZh: "Cursor",
    labelEn: "Cursor",
    hostId: "cursor",
    textClass: "lh-rotator-cursor",
    slotClass: "lh-rotator-slot--cursor",
  },
];

function RotatingAgentSlot({
  item,
  isZh,
}: {
  readonly item: HeroRotatorItem;
  readonly isZh: boolean;
}) {
  const label = isZh ? item.labelZh : item.labelEn;
  const sizerRef = useRef<HTMLSpanElement>(null);
  const [pillWidth, setPillWidth] = useState<number | null>(null);

  useEffect(() => {
    const el = sizerRef.current;
    if (!el) return;

    const measure = () => {
      const nextWidth = Math.ceil(el.getBoundingClientRect().width) + 2;
      if (nextWidth > 0) {
        setPillWidth((prev) => (prev === nextWidth ? prev : nextWidth));
      }
    };

    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [item.key, isZh]);

  return (
    <span className="relative inline-flex items-center">
      {/* Hidden exact-metrics twin for silky Dynamic-Island spring width transitions */}
      <span
        ref={sizerRef}
        aria-hidden="true"
        className="pointer-events-none invisible absolute left-0 top-0 inline-flex items-center gap-[0.18em] whitespace-nowrap border border-transparent px-[0.28em]"
      >
        <span className="size-[0.68em] shrink-0" />
        <span className="py-[0.08em] text-[0.86em] font-semibold leading-[1.15] tracking-[-0.03em]">
          {label}
        </span>
      </span>

      <motion.span
        initial={false}
        animate={pillWidth !== null ? { width: pillWidth } : undefined}
        transition={{
          width: { type: "spring", stiffness: 250, damping: 27, mass: 0.72 },
        }}
        className={`lh-rotator-slot ${item.slotClass} relative inline-flex h-[1.26em] items-center justify-center overflow-hidden rounded-[0.34em] px-[0.28em]`}
      >
        <span key={`glint-${item.key}`} aria-hidden="true" className="lh-rotator-glint" />

        <AnimatePresence mode="wait" initial={false}>
          <motion.span
            key={item.key}
            initial={{ opacity: 0, y: "48%", scale: 0.96 }}
            animate={{ opacity: 1, y: "0%", scale: 1 }}
            exit={{ opacity: 0, y: "-48%", scale: 0.96 }}
            transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
            className="relative z-10 inline-flex items-center justify-center gap-[0.18em] whitespace-nowrap"
          >
            {item.hostId === null ? (
              <LorelumMark variant="gradient" loading="eager" className="size-[0.66em] shrink-0" />
            ) : (
              <AgentIcon
                hostId={item.hostId}
                flat
                loading="eager"
                className="size-[0.68em] shrink-0"
              />
            )}
            <span
              className={`py-[0.08em] text-[0.86em] font-semibold leading-[1.15] tracking-[-0.03em] ${item.textClass}`}
            >
              {label}
            </span>
          </motion.span>
        </AnimatePresence>
      </motion.span>
    </span>
  );
}

function splitDiffLine(line: DiffLine): { readonly marker: string; readonly code: string } {
  if (line.kind === "removed" && line.text.startsWith("- ")) {
    return { marker: "-", code: line.text.slice(2) };
  }
  if (line.kind === "added" && line.text.startsWith("+ ")) {
    return { marker: "+", code: line.text.slice(2) };
  }
  if (line.kind === "context" && line.text.startsWith("  ")) {
    return { marker: " ", code: line.text.slice(2) };
  }
  return {
    marker: line.kind === "removed" ? "-" : line.kind === "added" ? "+" : " ",
    code: line.text,
  };
}

export function HeroSection() {
  const { content, locale } = useLandingI18n();
  const { hero, agentSection } = content;
  const hosts = agentSection.hosts;

  const [scenarioIdx, setScenarioIdx] = useState(0);
  const [rotatorIdx, setRotatorIdx] = useState(0);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [canvasPoints, setCanvasPoints] = useState<HeroCanvasPoints | null>(null);
  const [inView, setInView] = useState(true);

  const copyTimerRef = useRef<number | null>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const prismRef = useRef<HTMLDivElement>(null);
  const practiceRef = useRef<HTMLDivElement>(null);
  const chipElMapRef = useRef<Map<string, HTMLDivElement>>(new Map());

  const scenarios = hero.scenarios;
  const activeScenario = scenarios[scenarioIdx] ?? scenarios[0]!;
  const nextScenario = scenarios[(scenarioIdx + 1) % scenarios.length] ?? scenarios[0]!;
  const activeRotator = HERO_ROTATOR_ITEMS[rotatorIdx] ?? HERO_ROTATOR_ITEMS[0]!;
  const isZh = locale === "zh";

  // Symmetrical SSR-safe static SVG upward convergence curves across all 7 official hosts
  const agentConduits = useMemo(() => {
    const count = Math.max(1, hosts.length);
    const mid = (count - 1) / 2;
    return hosts.map((host, index) => {
      const sx = Number((((index + 0.5) / count) * 480).toFixed(2));
      const ex = Number((240 + (index - mid) * 9).toFixed(2));
      return {
        id: host.id,
        d: `M ${sx} 42 C ${sx} 20, ${ex} 22, ${ex} 0`,
        begin: `${((index * 0.37) % 2.4).toFixed(2)}s`,
      };
    });
  }, [hosts]);

  // Measure DOM anchors ONLY on mount & ResizeObserver (zero RAF, zero pointer re-renders)
  const measurePoints = useCallback(() => {
    const stage = stageRef.current;
    const prism = prismRef.current;
    const practice = practiceRef.current;
    if (!stage || !prism || !practice) return;

    const sRect = stage.getBoundingClientRect();
    if (sRect.width <= 0 || sRect.height <= 0) return;

    const pRect = prism.getBoundingClientRect();
    const prRect = practice.getBoundingClientRect();

    const chips = hero.chaosChips.flatMap((chip) => {
      const el = chipElMapRef.current.get(chip.id);
      if (!el) return [];
      const r = el.getBoundingClientRect();
      return [
        {
          id: chip.id,
          x: Math.round(r.right - sRect.left - 2),
          y: Math.round(r.top - sRect.top + r.height * 0.5),
        },
      ];
    });

    const next: HeroCanvasPoints = {
      width: Math.round(sRect.width),
      height: Math.round(sRect.height),
      isDesktop: sRect.width >= 960,
      chips,
      prismLeft: {
        x: Math.round(pRect.left - sRect.left),
        y: Math.round(pRect.top - sRect.top + pRect.height * 0.5),
      },
      prismRight: {
        x: Math.round(pRect.right - sRect.left),
        y: Math.round(pRect.top - sRect.top + pRect.height * 0.5),
      },
      practiceLeft: {
        x: Math.round(prRect.left - sRect.left),
        y: Math.round(prRect.top - sRect.top + prRect.height * 0.5),
      },
    };

    setCanvasPoints((prev) => {
      if (
        prev &&
        prev.width === next.width &&
        prev.height === next.height &&
        prev.isDesktop === next.isDesktop &&
        prev.prismLeft.x === next.prismLeft.x &&
        prev.prismLeft.y === next.prismLeft.y &&
        prev.practiceLeft.x === next.practiceLeft.x &&
        prev.chips.length === next.chips.length
      ) {
        return prev;
      }
      return next;
    });
  }, [hero.chaosChips]);

  useEffect(() => {
    const stage = stageRef.current;
    const section = sectionRef.current;
    if (!stage) return;

    let rafId = window.requestAnimationFrame(measurePoints);
    const resizeObserver = new ResizeObserver(() => {
      window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(measurePoints);
    });
    resizeObserver.observe(stage);

    const intersectionObserver = new IntersectionObserver(
      (entries) => {
        const visible = entries.some((entry) => entry.isIntersecting);
        setInView(visible);
      },
      { threshold: 0.02 },
    );
    intersectionObserver.observe(section ?? stage);

    return () => {
      window.cancelAnimationFrame(rafId);
      resizeObserver.disconnect();
      intersectionObserver.disconnect();
    };
  }, [measurePoints]);

  // Continuous, calm 4.2s auto-cycle across scenarios (paused only when scrolled offscreen)
  useEffect(() => {
    if (!inView) return;
    const id = window.setInterval(() => {
      setScenarioIdx((prev) => (prev + 1) % scenarios.length);
    }, AUTO_CYCLE_MS);
    return () => window.clearInterval(id);
  }, [inView, scenarios.length]);

  // Continuous 2.6s kinetic headline agent rotator (paused cleanly when scrolled offscreen)
  useEffect(() => {
    if (!inView) return;
    const id = window.setInterval(() => {
      setRotatorIdx((prev) => (prev + 1) % HERO_ROTATOR_ITEMS.length);
    }, ROTATOR_CYCLE_MS);
    return () => window.clearInterval(id);
  }, [inView]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopyPrompt = async () => {
    try {
      await navigator.clipboard.writeText(hero.agentSetupPrompt);
      setCopiedPrompt(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedPrompt(false), 2200);
    } catch {
      // Ignore unavailable clipboard in restricted contexts.
    }
  };

  const handleStagePointerMove = useCallback((event: PointerEvent<HTMLDivElement>) => {
    const el = stageRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    el.style.setProperty("--hx", `${(event.clientX - rect.left).toFixed(1)}px`);
    el.style.setProperty("--hy", `${(event.clientY - rect.top).toFixed(1)}px`);
    el.style.setProperty("--hg", "1");
  }, []);

  const handleStagePointerLeave = useCallback(() => {
    stageRef.current?.style.setProperty("--hg", "0");
  }, []);

  return (
    <section
      ref={sectionRef}
      id="landing-hero"
      className={`landing-hero relative mx-auto flex min-h-[100svh] w-full max-w-[1280px] flex-col justify-center px-4 pb-12 pt-24 sm:px-6 sm:pt-28 lg:pb-14 lg:pt-[92px] ${
        inView ? "" : "lh-offscreen"
      }`}
    >
      {/* Commanding Editorial Header — Instant SSR visible, living emerald gradient + 0.00px-shift Agent rotator */}
      <div className="mx-auto max-w-6xl text-center">
        <h1
          aria-label={
            isZh
              ? "一套工程知识层，让每个 Agent 在决策瞬间做对。"
              : "One Knowledge Layer. For Every Agent at every decision."
          }
          className="font-display text-[clamp(2.15rem,4.15vw,3.85rem)] font-semibold leading-[1.12] tracking-[-0.04em] text-[#0F1413] dark:text-[#F2F7F4]"
        >
          {isZh ? (
            <>
              <span className="block lg:whitespace-nowrap">
                一套<span className="lh-headline-gradient">工程知识层</span>，
              </span>
              <span className="mt-[0.1em] flex flex-wrap items-center justify-center gap-x-[0.16em] gap-y-1">
                <span>让</span>
                <RotatingAgentSlot item={activeRotator} isZh={true} />
                <span>在决策瞬间做对。</span>
              </span>
            </>
          ) : (
            <>
              <span className="block lg:whitespace-nowrap">
                One <span className="lh-headline-gradient">Knowledge Layer</span>.
              </span>
              <span className="mt-[0.1em] flex flex-wrap items-center justify-center gap-x-[0.2em] gap-y-1">
                <span>For</span>
                <RotatingAgentSlot item={activeRotator} isZh={false} />
                <span>at every decision.</span>
              </span>
            </>
          )}
        </h1>

        <p className="mx-auto mt-4 max-w-[42rem] text-balance text-[15.5px] leading-[1.58] text-[#5A646E] dark:text-[#96A8A0] sm:text-[17px]">
          {hero.subtitle}
        </p>

        {/* Two Clean Flat Tactile Pill CTAs */}
        <div className="mt-6 flex flex-wrap items-center justify-center gap-3.5">
          <Link
            to="/$lang/docs/$"
            params={{ lang: locale, _splat: "quickstart" }}
            className="lh-cta-primary group inline-flex h-11 items-center gap-2 rounded-full px-7 text-[14.5px] font-medium tracking-[-0.01em] text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#128061] sm:h-12 sm:text-[15px]"
          >
            <span className="relative z-10">{hero.primaryCta}</span>
            <ArrowRight className="relative z-10 size-4 transition-transform duration-200 group-hover:translate-x-0.5" />
          </Link>

          <button
            type="button"
            onClick={handleCopyPrompt}
            className="lh-cta-secondary inline-flex h-11 cursor-pointer items-center gap-2 rounded-full px-6 text-[14.5px] font-medium tracking-[-0.01em] text-[#141A18] hover:text-[#0E7054] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#128061] dark:text-[#EDF4F1] dark:hover:text-[#65D5A5] sm:h-12 sm:px-7 sm:text-[15px]"
          >
            <AnimatePresence mode="wait" initial={false}>
              {copiedPrompt ? (
                <motion.span
                  key="copied"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.16 }}
                  className="inline-flex items-center gap-2 text-[#0E7054] dark:text-[#65D5A5]"
                >
                  <Check className="size-4 text-[#128061] dark:text-[#52D9AF]" />
                  <span>{hero.secondaryCopied}</span>
                </motion.span>
              ) : (
                <motion.span
                  key="idle"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.16 }}
                  className="inline-flex items-center gap-2"
                >
                  <Copy className="size-3.5 text-[#67727D] dark:text-[#96A8A0]" />
                  <span>{hero.secondaryCta}</span>
                </motion.span>
              )}
            </AnimatePresence>
          </button>
        </div>
      </div>

      {/* Centerpiece Flagship Flat 2.5D Apple Liquid-Glass Stage */}
      <div
        ref={stageRef}
        onPointerMove={handleStagePointerMove}
        onPointerLeave={handleStagePointerLeave}
        className="lh-optical-stage mx-auto mt-7 w-full overflow-hidden rounded-[30px] px-5 py-7 sm:px-7 lg:mt-8 lg:px-8 lg:py-8"
      >
        <div aria-hidden="true" className="lh-stage-cursor-glow" />

        {/* Living 2-Layer Diagonal Emerald Wash + Layered Glowing SVG Fibers & Photon Orbs */}
        <HeroCanvas
          points={canvasPoints}
          activeChipIds={activeScenario.relatedChipIds}
          scenarioKey={activeScenario.id}
          inView={inView}
        />

        {/* 3-Zone Spatial Story: Staggered 2×5 Grid Sources -> Smoked Query Capsule & 7 macOS Squircle Agents -> Upright Practice Card */}
        <div className="relative z-10 grid grid-cols-1 items-center gap-7 lg:grid-cols-[minmax(0,0.98fr)_minmax(0,1.44fr)_minmax(0,1.12fr)] lg:gap-6">
          {/* ZONE 1 (LEFT): Real 2-Column × 5-Row Staggered CSS Grid — Zero Overlap, Zero Truncation */}
          <div className="mx-auto min-w-0 w-full max-w-[390px] select-none lg:mx-0 lg:max-w-none">
            <div className="grid grid-cols-2 items-center gap-x-2 gap-y-3 pb-2.5">
              {hero.chaosChips.map((chip, index) => {
                const meta = CHIP_META[chip.id] ?? { icon: FileText, tilt: 0 };
                const Icon = meta.icon;
                const isRelated = activeScenario.relatedChipIds.includes(chip.id);
                const isRightCol = index % 2 === 1;
                const depthClass = isRelated
                  ? "lh-chip-active"
                  : chip.depth === 1
                    ? "lh-chip-d1"
                    : chip.depth === 2
                      ? "lh-chip-d2"
                      : "lh-chip-d3";

                const idleOpacity = chip.depth === 1 ? 0.72 : chip.depth === 2 ? 0.86 : 0.95;
                const idleScale = chip.depth === 1 ? 0.96 : 0.99;

                return (
                  <div
                    key={chip.id}
                    className={`flex min-w-0 ${isRightCol ? "translate-y-2.5 justify-end" : "justify-start"}`}
                  >
                    <motion.div
                      ref={(node) => {
                        if (node) {
                          chipElMapRef.current.set(chip.id, node);
                        } else {
                          chipElMapRef.current.delete(chip.id);
                        }
                      }}
                      initial={false}
                      animate={{
                        rotate: isRelated ? meta.tilt * 0.25 : meta.tilt,
                        scale: isRelated ? 1.04 : idleScale,
                        y: isRelated ? -1.5 : 0,
                        opacity: isRelated ? 1 : idleOpacity,
                      }}
                      transition={{ type: "spring", stiffness: 260, damping: 24 }}
                      className={`lh-chip ${depthClass} inline-flex items-center gap-1 whitespace-nowrap px-2 py-1.5 text-left`}
                    >
                      <Icon
                        className={`size-3.5 shrink-0 transition-colors duration-300 ${
                          isRelated
                            ? "text-[#128061] dark:text-[#52D9AF]"
                            : "text-[#8A96A1] dark:text-[#7A8F86]"
                        }`}
                      />
                      <span
                        className={`text-[10.5px] font-medium tracking-[-0.018em] transition-colors duration-300 xl:text-[11px] ${
                          isRelated
                            ? "text-[#0F1413] dark:text-[#E8F8F2]"
                            : "text-[#46525C] dark:text-[#9EB0A8]"
                        }`}
                      >
                        {chip.label}
                      </span>
                      {chip.meta ? (
                        <span className="shrink-0 text-[9.5px] font-normal text-[#87939E] dark:text-[#7E9289]">
                          {chip.meta}
                        </span>
                      ) : null}
                    </motion.div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* ZONE 2 (CENTER): Locked Smoked Liquid-Glass Query Capsule + Frameless macOS 7-Agent Dock */}
          <div className="flex min-w-0 flex-col items-center">
            <div
              ref={prismRef}
              className="lh-smoked-capsule flex h-[156px] w-full max-w-[490px] flex-col justify-between px-4 py-4 text-left text-white"
            >
              <div aria-hidden="true" className="lh-capsule-sheen" />

              {/* Subtle diagonal glass shimmer sweep on scenario transition */}
              <div
                key={`cap-sheen-${activeScenario.id}`}
                aria-hidden="true"
                className="lh-arrival-sheen lh-capsule-arrival"
              />

              {/* Locked Top Header Row with Official 45° Gradient LorelumMark */}
              <div className="relative z-10 flex h-5 items-center justify-between gap-3">
                <div className="inline-flex items-center gap-2 text-[12px] font-medium text-[#A7F3D0]">
                  <LorelumMark variant="gradient" loading="eager" className="size-4 shrink-0" />
                  <span>{hero.queryHeaderLabel}</span>
                </div>

                {/* Minimal Passive Cycle Indicator Dots */}
                <div aria-hidden="true" className="flex items-center gap-1.5">
                  {scenarios.map((s, idx) => {
                    const active = idx === scenarioIdx;
                    return (
                      <span
                        key={s.id}
                        className={`relative h-1.5 overflow-hidden rounded-full transition-[width,background-color] duration-300 ${
                          active ? "w-6 bg-white/20" : "w-1.5 bg-white/25"
                        }`}
                      >
                        {active ? (
                          <span
                            key={`prog-${scenarioIdx}`}
                            className="lh-cycle-progress absolute inset-0 rounded-full bg-[#6EE0B6]"
                          />
                        ) : null}
                      </span>
                    );
                  })}
                </div>
              </div>

              {/* Strictly Locked Single-Line Query Slot (h-[44px]) — Zero Wrap, Zero Height Shift */}
              <div className="relative z-10 flex h-[44px] items-center overflow-hidden">
                <AnimatePresence mode="wait" initial={false}>
                  <motion.div
                    key={activeScenario.id}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 0.28, ease: "easeInOut" }}
                    className="flex w-full min-w-0 items-center justify-between gap-2"
                  >
                    <p
                      className={`min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap font-mono leading-snug text-white/95 ${
                        locale === "en"
                          ? "text-[11px] tracking-[-0.028em] xl:text-[11.5px]"
                          : "text-[12.5px] xl:text-[13px]"
                      }`}
                    >
                      <span className="select-none text-[#4ADE80]">$ </span>
                      <span className="text-[#A7F3D0]/95">lore query </span>
                      <span className="text-[#F8FAFC]">&quot;{activeScenario.query}&quot;</span>
                    </p>

                    <span className="lh-score-pill shrink-0 rounded-md px-1.5 py-0.5 font-mono text-[11px] font-semibold text-[#A7F3D0]">
                      {activeScenario.score}
                    </span>
                  </motion.div>
                </AnimatePresence>
              </div>

              {/* Locked Passive Next-Query Ticker (h-[28px]) */}
              <div className="relative z-10 flex h-[28px] items-center border-t border-white/[0.08] pt-2.5 font-mono text-[11px] text-white/48">
                <AnimatePresence mode="wait" initial={false}>
                  <motion.span
                    key={nextScenario.id}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 0.28, ease: "easeInOut" }}
                    className="block w-full truncate"
                  >
                    {hero.nextQueryPrefix}: lore query &quot;{nextScenario.query}&quot;
                  </motion.span>
                </AnimatePresence>
              </div>
            </div>

            {/* 7 Symmetrical Layered Glowing Upward Conduits + Gliding Luminous Energy Orbs */}
            <div className="relative h-[42px] w-full max-w-[490px]">
              {/* Mobile (< sm) symmetrical 3-strand mini convergence fan */}
              <svg
                aria-hidden="true"
                viewBox="0 0 180 42"
                preserveAspectRatio="none"
                className="mx-auto block h-full w-44 overflow-visible sm:hidden"
              >
                <defs>
                  <radialGradient id="lh-agent-orb-mobile" cx="50%" cy="50%" r="50%">
                    <stop offset="0%" stopColor="#FFFFFF" stopOpacity="1" />
                    <stop offset="40%" stopColor="#A7F3D0" stopOpacity="0.9" />
                    <stop offset="100%" stopColor="#34BA90" stopOpacity="0" />
                  </radialGradient>
                </defs>
                {[30, 90, 150].map((sx, idx) => {
                  const ex = 90 + (idx - 1) * 14;
                  const d = `M ${sx} 42 C ${sx} 20, ${ex} 22, ${ex} 0`;
                  return (
                    <g key={sx}>
                      <path
                        d={d}
                        fill="none"
                        stroke="#34BA90"
                        strokeOpacity="0.2"
                        strokeWidth="3.8"
                        strokeLinecap="round"
                      />
                      <path
                        d={d}
                        fill="none"
                        stroke="#2AB286"
                        strokeOpacity="0.52"
                        strokeWidth="1.25"
                        strokeLinecap="round"
                      />
                      {inView ? (
                        <circle r="3.6" fill="url(#lh-agent-orb-mobile)">
                          <animateMotion
                            dur="2.4s"
                            repeatCount="indefinite"
                            path={d}
                            begin={`${(idx * 0.7).toFixed(2)}s`}
                          />
                        </circle>
                      ) : null}
                    </g>
                  );
                })}
              </svg>

              {/* Desktop / Tablet (sm+) exact 7-strand symmetrical fan with upward photon orbs */}
              <svg
                aria-hidden="true"
                viewBox="0 0 480 42"
                preserveAspectRatio="none"
                className="hidden h-full w-full overflow-visible sm:block"
              >
                <defs>
                  <radialGradient id="lh-agent-orb-glow" cx="50%" cy="50%" r="50%">
                    <stop offset="0%" stopColor="#FFFFFF" stopOpacity="1" />
                    <stop offset="35%" stopColor="#B8FBE0" stopOpacity="0.92" />
                    <stop offset="70%" stopColor="#34BA90" stopOpacity="0.4" />
                    <stop offset="100%" stopColor="#34BA90" stopOpacity="0" />
                  </radialGradient>
                </defs>
                {agentConduits.map((conduit) => (
                  <g key={conduit.id}>
                    <path
                      d={conduit.d}
                      fill="none"
                      stroke="#34BA90"
                      strokeOpacity="0.18"
                      strokeWidth="3.8"
                      strokeLinecap="round"
                    />
                    <path
                      d={conduit.d}
                      fill="none"
                      stroke="#2AB286"
                      strokeOpacity="0.52"
                      strokeWidth="1.25"
                      strokeLinecap="round"
                    />
                    {inView ? (
                      <circle r="3.8" fill="url(#lh-agent-orb-glow)">
                        <animateMotion
                          dur="2.6s"
                          repeatCount="indefinite"
                          path={conduit.d}
                          begin={conduit.begin}
                        />
                      </circle>
                    ) : null}
                  </g>
                ))}
              </svg>
            </div>

            {/* 7 Frameless macOS-Dock Style Official Agent Squircles (ZERO Double-Boxing!) */}
            <div className="w-full max-w-[490px] pt-0.5">
              <div className="flex flex-wrap items-start justify-center gap-x-3 gap-y-3 sm:grid sm:grid-cols-7 sm:gap-x-1 sm:gap-y-0">
                {hosts.map((host) => (
                  <div key={host.id} className="group flex flex-col items-center">
                    <AgentIcon
                      hostId={host.id}
                      loading="eager"
                      className="size-10 transition-transform duration-200 group-hover:-translate-y-1 sm:size-11"
                    />
                    <span className="mt-2 whitespace-nowrap text-[10.5px] font-medium leading-none tracking-[-0.025em] text-[#3B4752] dark:text-[#C4D3CC] xl:text-[11px]">
                      {host.name}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            {/* Quiet Carrier Caption */}
            <p className="mt-3 text-center text-[11.5px] text-[#737F8A] dark:text-[#7E9289]">
              {hero.carrierCaption}
            </p>
          </div>

          {/* ZONE 3 (RIGHT): Strictly Locked-Height (h-[256px]) Pure-Flat Practice Card — Zero Diff Overflow */}
          <div className="mx-auto min-w-0 w-full max-w-[420px] lg:mx-0 lg:max-w-none">
            <div ref={practiceRef} className="lh-practice-card h-[256px] w-full p-5 text-left">
              {/* Delicate diagonal Liquid-Glass arrival shimmer sweep */}
              <div
                key={`sheen-${activeScenario.id}`}
                aria-hidden="true"
                className="lh-arrival-sheen"
              />

              <div className="relative z-10 h-full">
                <AnimatePresence mode="wait" initial={false}>
                  <motion.div
                    key={activeScenario.id}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 0.28, ease: "easeInOut" }}
                    className="flex h-full flex-col justify-between"
                  >
                    <div>
                      {/* Locked ID & Stage Row (h-5) */}
                      <div className="flex h-5 items-center justify-between gap-2">
                        <span className="truncate font-mono text-[11.5px] font-medium text-[#117A5C] dark:text-[#52D9AF]">
                          {activeScenario.practiceId}
                        </span>
                        <span className="shrink-0 rounded-full bg-[#0F241E]/[0.05] px-2.5 py-0.5 font-mono text-[10px] font-medium text-[#62707B] dark:bg-white/[0.08] dark:text-[#9EB0A8]">
                          {activeScenario.practiceStage}
                        </span>
                      </div>

                      {/* Locked Title Slot (h-[28px], single crisp line) */}
                      <div className="mt-2 flex h-[28px] items-center">
                        <h2
                          title={activeScenario.practiceTitle}
                          className="font-display w-full truncate text-[18px] font-semibold leading-none tracking-[-0.024em] text-[#0F1413] dark:text-[#F2F7F4] xl:text-[19px]"
                        >
                          {activeScenario.practiceTitle}
                        </h2>
                      </div>

                      {/* Locked 3-Line Recessed Diff Plate — Strictly overflow-hidden, scrollWidth <= clientWidth */}
                      <div className="lh-diff-surface mt-3 flex h-[102px] flex-col justify-center overflow-hidden rounded-xl px-3.5 py-3 font-mono text-[11.5px] leading-[1.72]">
                        {activeScenario.diff.map((line, idx) => {
                          const { marker, code } = splitDiffLine(line);
                          const colorClass =
                            line.kind === "removed"
                              ? "text-[#C62845] dark:text-[#FB7185]"
                              : line.kind === "added"
                                ? "text-[#0F7657] dark:text-[#65E4B9]"
                                : "text-[#6D7A85] dark:text-[#849990]";

                          return (
                            <div
                              key={idx}
                              className={`flex items-baseline gap-1.5 whitespace-pre ${colorClass}`}
                            >
                              <span
                                aria-hidden="true"
                                className="w-2.5 shrink-0 select-none font-semibold"
                              >
                                {marker}
                              </span>
                              <span>{code}</span>
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    {/* Locked Emerald Confirmation Footer (h-[22px]) */}
                    <div className="flex h-[22px] items-center gap-2 text-[12px] font-medium text-[#117055] dark:text-[#65D5A5]">
                      <CheckCircle2 className="size-4 shrink-0 text-[#128061] dark:text-[#52D9AF]" />
                      <span className="truncate">{activeScenario.statusNote}</span>
                    </div>
                  </motion.div>
                </AnimatePresence>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
